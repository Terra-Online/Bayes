import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";

import { wrapDatabaseWithSchemaCache } from "./schemaCacheWrapper";

describe("validated D1 metadata isolation", () => {
  const databases: TestDatabase[] = [];
  afterEach(() => databases.splice(0).forEach((database) => database.close()));
  function setup() {
    const database = createTestDatabase();
    databases.push(database);
    database.sqlite.exec(
      "INSERT INTO users (id, name, email, nickname, uid_number, uid_suffix) VALUES ('user', 'First', 'first@example.test', 'First', 100001, 'AA')",
    );
    return database;
  }

  it("preserves actual view and table columns while rejecting absent or differently named models", async () => {
    const database = setup();
    database.sqlite.exec("CREATE VIEW auth_view AS SELECT id, email FROM users");
    const models = new Set(["users", "auth_view", "AUTH_SESSIONS", "missing"]);
    const cold = wrapDatabaseWithSchemaCache(database.db, undefined, () => models);
    const catalog = await cold.db
      .prepare(
        'select "name", "type" from "sqlite_master" where "type" in (?, ?) and "name" not like ? and "name" not like ? and "name" != ? and "name" != ?',
      )
      .bind("table", "view", "sqlite_%", "_cf_%", "kysely_migration", "kysely_migration_lock")
      .all();
    expect(catalog.results).toEqual(
      expect.arrayContaining([
        { name: "users", type: "table" },
        { name: "auth_view", type: "view" },
      ]),
    );
    expect(catalog.results).toHaveLength(2);
    const columns = await cold.db.batch(
      ["users", "auth_view"].map((model) =>
        cold.db.prepare("SELECT * FROM pragma_table_info(?)").bind(model),
      ),
    );
    expect(columns.map((result) => result.results)).toEqual([
      database.sqlite.prepare("PRAGMA table_info(users)").all(),
      database.sqlite.prepare("PRAGMA table_info(auth_view)").all(),
    ]);
    expect(database.queries).toHaveLength(1);
  });

  it("shares only plain completed schema results, without exposing mutable cached rows", async () => {
    const database = setup();
    const cold = wrapDatabaseWithSchemaCache(database.db);
    const result = await cold.db.prepare("SELECT * FROM pragma_table_info(?)").bind("users").all();
    const warm = wrapDatabaseWithSchemaCache(database.db, new Map(cold.getUncachedResults()));
    result.results[0]!.name = "mutated-by-caller";
    const cached = await warm.db.prepare("SELECT * FROM pragma_table_info(?)").bind("users").all();
    expect(cached.results[0]!.name).toBe("id");
    cached.results[0]!.name = "another-mutation";
    expect(
      (await warm.db.prepare("SELECT * FROM pragma_table_info(?)").bind("users").all()).results[0]!
        .name,
    ).toBe("id");
    expect(database.queries).toHaveLength(1);
    expect(cached.meta.rows_read).toBe(0);
  });

  it("uses native business statements without preparing them again on bind", async () => {
    const database = setup();
    const prepare = vi.spyOn(database.db, "prepare");
    const wrapped = wrapDatabaseWithSchemaCache(database.db);
    const statement = wrapped.db.prepare("SELECT name FROM users WHERE id = ?1");
    expect(statement).toBe(prepare.mock.results[0]!.value);
    await statement.bind("user").first();
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("always sends business queries and mixed atomic batches to D1", async () => {
    const database = setup();
    const cold = wrapDatabaseWithSchemaCache(database.db);
    await cold.db.prepare("SELECT * FROM pragma_table_info(?)").bind("users").all();
    const warm = wrapDatabaseWithSchemaCache(database.db, new Map(cold.getUncachedResults()));
    const query = "SELECT name FROM users WHERE id = ?1";
    expect(await warm.db.prepare(query).bind("user").first("name")).toBe("First");
    database.sqlite.exec("UPDATE users SET name = 'Changed' WHERE id = 'user'");
    const result = await warm.db.batch([
      warm.db.prepare("SELECT * FROM pragma_table_info(?)").bind("users"),
      warm.db.prepare(query).bind("user"),
    ]);
    expect(result[1]!.results).toMatchObject([{ name: "Changed" }]);
    expect(database.queries.filter(({ sql }) => sql === query)).toHaveLength(2);
    expect(database.queries.filter(({ sql }) => /pragma_table_info/.test(sql))).toHaveLength(2);
  });
});

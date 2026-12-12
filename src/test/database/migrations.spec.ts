import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyHeatmapMigrations, applyMigrations, migrations } from "./migrations";

describe("D1 migration chain", () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(":memory:");
  });

  afterEach(() => database.close());

  const apply = (files: string[]) => applyMigrations(database, files);

  function columns() {
    return database
      .prepare("PRAGMA table_info(users)")
      .all()
      .map((row) => row.name);
  }

  it("initializes a fresh database without manual compatibility SQL", () => {
    apply(migrations);

    expect(columns()).not.toContain("ef_pass");
    expect(columns()).toContain("progress_retained_point_ids");
    expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    database.exec(`INSERT INTO users (id, email, nickname, uid_number, uid_suffix)
      VALUES ('fresh-user', 'fresh@example.test', 'Fresh', 100001, 'AA');`);
    expect(database.prepare("SELECT role FROM users WHERE id = 'fresh-user'").get()?.role).toBe(
      "n",
    );
  });

  it("preserves private counts and deduplicates only identical heatmap tile bytes", () => {
    applyHeatmapMigrations(database, ["0001_heatmap_init.sql"]);
    database.exec(`
      INSERT INTO hm_admit VALUES (42, zeroblob(16), 'a', -2, 3);
      INSERT INTO hm_cell VALUES (42, 'b', -2, 3, 9007199254740993), (43, 'a', -2, 3, 2);
      INSERT INTO hm_object VALUES ('old', 'e1', 'gzip', x'0001', 1000),
        ('current', 'e1', 'gzip', x'0001', NULL), ('other', 'e2', 'identity', x'0002', NULL);`);
    const counts =
      "SELECT hour, scene, cx, cz, CAST(n AS TEXT) AS n FROM hm_cell ORDER BY hour, scene";
    const tiles = "SELECT * FROM hm_object ORDER BY key";
    const originalCounts = database.prepare(counts).all();
    const originalTiles = database.prepare(tiles).all();
    applyHeatmapMigrations(database, ["0002_compact_heatmap.sql"]);
    database.exec(`
      INSERT INTO hm_admit VALUES (42, zeroblob(16), 'a', -2, 3);
      INSERT INTO hm_object VALUES ('current', 'e1', 'gzip', x'0001', NULL);`);
    expect(database.prepare(counts).all()).toEqual(originalCounts);
    expect(database.prepare(tiles).all()).toEqual(originalTiles);
    expect(database.prepare("SELECT COUNT(*) AS n FROM hm_payload").get()).toEqual({ n: 2 });
    expect(() =>
      database.exec("INSERT INTO hm_object VALUES ('new', 'e1', 'gzip', x'ffff', NULL)"),
    ).toThrow(/ETag/);
    expect(database.prepare(tiles).all()).toEqual(originalTiles);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("adds only the account-level heatmap preference to the primary chain after multi-binding", () => {
    const migration = "0044_heatmap_preference.sql";
    apply(migrations.filter((file) => file < migration));
    database.exec(`INSERT INTO users (id, email, nickname, uid_number, uid_suffix)
      VALUES ('preference-user', 'preference@example.test', 'Owner', 100001, 'AA');`);
    const before = database.prepare("SELECT * FROM users").get();
    apply([migration]);
    expect(database.prepare("SELECT * FROM users").get()).toEqual(before);
    expect(database.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'hm_*'").all()).toEqual(
      [],
    );
    database.exec(
      "INSERT INTO heatmap_preference (uid, enabled, changed_at, notice_version) VALUES ('preference-user', 0, '2026-12-02T00:00:00Z', 'v1')",
    );
    expect(database.prepare("SELECT enabled, revision FROM heatmap_preference").get()).toEqual({
      enabled: 0,
      revision: 1,
    });
    database.exec("DELETE FROM users WHERE id = 'preference-user'");
    expect(database.prepare("SELECT uid FROM heatmap_preference").all()).toEqual([]);
  });

  it("preserves a user through the role migration without copying legacy credentials", () => {
    apply(migrations.filter((file) => file < "0004"));
    database.exec(`ALTER TABLE users ADD COLUMN ef_pass TEXT;
      INSERT INTO users (uid, email, password_hash, nickname, role, points, ef_pass)
      VALUES ('legacy-user', 'legacy@example.test', '', 'Legacy', 'admin', 10, 'synthetic-secret');`);
    apply(migrations.filter((file) => file >= "0004" && file < "0005"));

    expect(database.prepare("SELECT uid, role, points, ef_pass FROM users").get()).toEqual({
      uid: "legacy-user",
      role: "a",
      points: 10,
      ef_pass: null,
    });
  });

  it("removes an existing legacy column without changing users or cascading to bindings", () => {
    apply(migrations.filter((file) => file < "0017"));
    database.exec(`INSERT INTO users (uid, email, password_hash, nickname, ef_pass)
      VALUES ('bound-user', 'bound@example.test', '', 'Bound', 'synthetic-secret');
      INSERT INTO endfield_bindings (uid, provider, server_id, role_id, cred_enc, token_enc)
      VALUES ('bound-user', 'skland', 1, 'role', 'synthetic-cred', 'synthetic-token');`);
    const before = database.prepare("SELECT * FROM users").get()!;
    delete before.ef_pass;
    const binding = database.prepare("SELECT * FROM endfield_bindings").get();

    apply(migrations.filter((file) => file >= "0017" && file < "0018"));

    expect(columns()).not.toContain("ef_pass");
    expect(database.prepare("SELECT * FROM users").get()).toEqual(before);
    expect(database.prepare("SELECT * FROM endfield_bindings").get()).toEqual(binding);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    apply(migrations.filter((file) => file >= "0018" && file < "0039"));
    expect(database.prepare("SELECT uid FROM users").get()?.uid).toBe("bound-user");
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("backfills separate Endfield accounts and versions from enabled and disabled historical bindings", () => {
    apply(migrations.filter((file) => file < "0043"));
    const legacyV1 = '{"version":1,"deviceId":"old-device"}';
    const legacyV3 = '{"version":3,"deviceId":"stored-device"}';
    const fallback = '{"version":3,"deviceId":"role-profile"}';
    const rows = [
      {
        uid: "legacy-a",
        provider: "skland",
        role: "shared",
        status: "enabled",
        profile: legacyV3,
        expected: legacyV3,
      },
      {
        uid: "legacy-乙",
        provider: "skport",
        role: "shared",
        status: "disabled",
        profile: "   ",
        expected: fallback,
      },
      {
        uid: "legacy-c",
        provider: "skland",
        role: "shared",
        status: "disabled",
        profile: legacyV1,
        expected: fallback,
      },
      {
        uid: "legacy-d",
        provider: "skport",
        role: "unseeded",
        status: "enabled",
        profile: null,
        expected: null,
      },
    ];
    for (const [index, row] of rows.entries()) {
      database
        .prepare(`INSERT INTO users (id, email, nickname, uid_number, uid_suffix)
        VALUES (?, ?, ?, ?, 'AA')`)
        .run(row.uid, `${index}@example.test`, `Legacy ${index}`, 100001 + index);
      database
        .prepare(`INSERT INTO endfield_bindings
        (uid, provider, server_id, role_id, role_nickname, server_name, cred_enc, token_enc,
         account_token_enc, device_profile, status, created_at, updated_at)
        VALUES (?, ?, 2, ?, 'Nickname', 'Server', ?, 'signing-token', 'account-token', ?, ?, 'created', 'updated')`)
        .run(row.uid, row.provider, row.role, `credential:${row.uid}`, row.profile, row.status);
    }
    database
      .prepare(
        "INSERT INTO endfield_role_device_profiles (role_id, device_profile) VALUES ('shared', ?)",
      )
      .run(fallback);

    apply(["0043_endfield_multi_binding.sql"]);

    for (const row of rows) {
      const accountId = `legacy:${row.provider}:${Buffer.from(row.uid).toString("hex")}`;
      expect(
        database.prepare("SELECT * FROM endfield_binding_accounts WHERE uid = ?").get(row.uid),
      ).toEqual({
        account_id: accountId,
        uid: row.uid,
        provider: row.provider,
        official_uid: null,
        cred_enc: `credential:${row.uid}`,
        token_enc: "signing-token",
        account_token_enc: "account-token",
        device_profile: row.expected,
        catalog_synced_at: null,
        needs_reauth: 0,
        revision: 1,
        created_at: "created",
        updated_at: "updated",
      });
      expect(
        database.prepare("SELECT * FROM endfield_binding_roles WHERE uid = ?").all(row.uid),
      ).toEqual([
        {
          uid: row.uid,
          provider: row.provider,
          server_id: 2,
          role_id: row.role,
          account_id: accountId,
          role_nickname: "Nickname",
          level: 0,
          server_type: null,
          server_name: "Server",
          is_default: 0,
          updated_at: "updated",
        },
      ]);
      expect(
        database
          .prepare(
            "SELECT account_id, status, binding_version FROM endfield_bindings WHERE uid = ?",
          )
          .get(row.uid),
      ).toEqual({ account_id: accountId, status: row.status, binding_version: 1 });
      expect(
        database
          .prepare("SELECT version FROM endfield_binding_versions WHERE uid = ?")
          .get(row.uid),
      ).toEqual({ version: 1 });
    }

    const matching = database
      .prepare("SELECT account_id FROM endfield_binding_accounts WHERE uid = 'legacy-a'")
      .get()!;
    const insertRole = database.prepare(`INSERT INTO endfield_binding_roles
      (uid, provider, server_id, role_id, account_id) VALUES (?, ?, 2, 'forbidden', ?)`);
    expect(() => insertRole.run("legacy-c", "skland", matching.account_id!)).toThrow(/FOREIGN KEY/);
    expect(() => insertRole.run("legacy-a", "skport", matching.account_id!)).toThrow(/FOREIGN KEY/);

    database.exec("INSERT INTO endfield_binding_flow_receipts VALUES ('flow', 'legacy-a', 123)");
    database.exec("DELETE FROM users WHERE id = 'legacy-a'");
    for (const table of [
      "endfield_bindings",
      "endfield_binding_accounts",
      "endfield_binding_roles",
      "endfield_binding_versions",
      "endfield_binding_flow_receipts",
    ]) {
      expect(database.prepare(`SELECT * FROM ${table} WHERE uid = 'legacy-a'`).all()).toEqual([]);
    }
    expect(database.prepare("SELECT COUNT(*) AS count FROM endfield_binding_roles").get()).toEqual({
      count: 3,
    });
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("rolls back all of 0043 when a historical binding cannot be backfilled", () => {
    apply(migrations.filter((file) => file < "0043"));
    database.exec(`INSERT INTO users (id, email, nickname, uid_number, uid_suffix)
      VALUES ('legacy', 'legacy@example.test', 'Legacy', 100001, 'AA');
      INSERT INTO endfield_bindings (uid, provider, server_id, role_id, cred_enc, token_enc)
      VALUES ('legacy', 'skland', 1, 'legacy-role', 'cred', 'token');
      CREATE TRIGGER fail_endfield_backfill BEFORE UPDATE ON endfield_bindings
      BEGIN SELECT RAISE(ABORT, 'injected backfill failure'); END;`);
    const before = database.prepare("SELECT * FROM endfield_bindings").all();
    expect(() => apply(["0043_endfield_multi_binding.sql"])).toThrow("injected backfill failure");
    expect(database.prepare("SELECT * FROM endfield_bindings").all()).toEqual(before);
    expect(
      database
        .prepare(
          `SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'endfield_binding_*'`,
        )
        .all(),
    ).toEqual([]);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    database.exec("DROP TRIGGER fail_endfield_backfill");
    apply(["0043_endfield_multi_binding.sql"]);
    expect(database.prepare("SELECT role_id FROM endfield_binding_roles").get()).toEqual({
      role_id: "legacy-role",
    });
  });
});

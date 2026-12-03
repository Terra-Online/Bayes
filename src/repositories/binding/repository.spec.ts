import { afterEach, beforeEach, expect, it } from "vitest";

import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertUser } from "@/test/fixtures/users";

import { saveBinding } from "./repository";

let database: TestDatabase;
beforeEach(() => {
  database = createTestDatabase();
  insertUser(database.sqlite, { uid: "user" });
});
afterEach(() => database.close());

it("reports a schema error rather than persisting an incomplete binding", async () => {
  database.sqlite.exec("ALTER TABLE endfield_bindings DROP COLUMN account_token_enc");
  await expect(
    saveBinding(
      database.db,
      "user",
      "skland",
      { serverId: 1, roleId: "role", nickname: "name", serverName: "server" },
      {
        cred: "cred",
        token: "token",
        accountToken: "account",
      },
    ),
  ).rejects.toThrow("account_token_enc");
  expect(
    database.sqlite.prepare("SELECT COUNT(*) AS count FROM endfield_bindings").get()!.count,
  ).toBe(0);
  expect(database.sqlite.prepare("SELECT * FROM endfield_binding_accounts").all()).toEqual([]);
  expect(database.sqlite.prepare("SELECT * FROM endfield_binding_roles").all()).toEqual([]);
  expect(database.sqlite.prepare("SELECT * FROM endfield_binding_versions").all()).toEqual([]);
});

it("keeps helper bindings and their account, role, and version rows consistent", async () => {
  const role = { serverId: 1, roleId: "001", nickname: "Explorer", serverName: "Server" };
  await saveBinding(database.db, "user", "skland", role, {
    cred: "old-cred",
    token: "old-token",
    accountToken: "account-token",
  });
  const accountId = database.sqlite
    .prepare("SELECT account_id FROM endfield_bindings")
    .get()?.account_id;
  await saveBinding(database.db, "user", "skland", role, { cred: "new-cred", token: "new-token" });

  expect(
    database.sqlite
      .prepare(`SELECT account_id, cred_enc, token_enc, account_token_enc, revision
    FROM endfield_binding_accounts`)
      .all(),
  ).toEqual([
    {
      account_id: accountId,
      cred_enc: "new-cred",
      token_enc: "new-token",
      account_token_enc: "account-token",
      revision: 2,
    },
  ]);
  expect(
    database.sqlite.prepare("SELECT account_id, role_id FROM endfield_binding_roles").all(),
  ).toEqual([{ account_id: accountId, role_id: "001" }]);
  expect(
    database.sqlite
      .prepare("SELECT account_id, binding_version, status FROM endfield_bindings")
      .get(),
  ).toEqual({ account_id: accountId, binding_version: 2, status: "enabled" });
  expect(database.sqlite.prepare("SELECT version FROM endfield_binding_versions").get()).toEqual({
    version: 2,
  });
});

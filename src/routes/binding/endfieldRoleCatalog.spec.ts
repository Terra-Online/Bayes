import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decryptSecret, encryptSecret } from "@/lib/crypto";
import {
  bindingRolesResponseSchema,
  refreshBindingRolesResponseSchema,
} from "@/routes/schema/binding";
import { createEndfieldDeviceProfile } from "@/services/official/client/deviceProfile";
import { getSignature } from "@/services/official/client/signature";
import type { EndfieldRoleOption } from "@/services/official/client/types";
import { createTestDatabase } from "@/test/database/createTestDatabase";
import { applyMigrations, migrations } from "@/test/database/migrations";
import { testAuthConfig } from "@/test/fixtures/auth";
import {
  createEndfieldHttpFixture,
  endfieldCatalogResponse,
  type EndfieldFlowFixtureOptions,
  type EndfieldHttpFixture,
  talosRole,
  wulingRole,
} from "@/test/fixtures/endfieldHttp";

const pending = vi.hoisted(() => new Map<string, { value: unknown; expiresAt: number }>());
vi.mock("@upstash/redis", () => ({
  Redis: class {
    async set(key: string, value: string, options: { ex: number }) {
      pending.set(key, { value: JSON.parse(value), expiresAt: Date.now() + options.ex * 1000 });
      return "OK";
    }
    async get(key: string) {
      return pending.get(key)?.value ?? null;
    }
    async del(key: string) {
      return Number(pending.delete(key));
    }
  },
}));
vi.mock("@/services/official/officialMarkerHashToPointId.json", () => ({ default: {} }));

const base = "/binding/v1/endfield";
const thirdRole = { ...talosRole, serverId: 3, roleId: "third-role", nickname: "Third Role" };
const portProfile = "skport-profile-for-owner-123456";
let fixture: EndfieldHttpFixture;

beforeEach(() => {
  fixture = createEndfieldHttpFixture(pending);
});
afterEach(() => {
  fixture.database.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function authorize(
  roles: EndfieldRoleOption[],
  options: EndfieldFlowFixtureOptions = {},
  uid = "owner",
  kind: "code" | "token" = "token",
) {
  const flow = await fixture.startFlow(uid, roles, kind, options);
  const result = await fixture.selectRole(flow, roles[0], uid);
  expect(result.status).toBe(200);
  return String(fixture.storedBinding(uid)?.account_id);
}

async function catalog() {
  const response = await fixture.request(`${base}/roles`);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return bindingRolesResponseSchema.parse(await response.json());
}

async function refresh(accountId?: string) {
  const response = await fixture.post(
    `${base}/roles/refresh`,
    accountId === undefined ? undefined : JSON.stringify({ accountId }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return refreshBindingRolesResponseSchema.parse(await response.json());
}

function switchRole(role: EndfieldRoleOption, expectedVersion?: number, provider = "skland") {
  return fixture.request(`${base}/switch-role`, {
    provider,
    serverId: role.serverId,
    roleId: role.roleId,
    expectedVersion,
  });
}

function serveCatalogs(responses: Record<string, () => Response | Promise<Response>>) {
  fixture.external.mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    expect(new URL(request.url).pathname).toBe("/api/v1/game/player/binding");
    expect(request.headers.get("sign")).toBeTruthy();
    const credential = request.headers.get("cred")!;
    const response = responses[credential];
    if (!response) {
      throw new Error(`Unexpected catalog credential: ${credential}`);
    }
    return response();
  });
}

function storedAccount(accountId: string) {
  return fixture.database.sqlite
    .prepare("SELECT * FROM endfield_binding_accounts WHERE account_id = ?")
    .get(accountId);
}

function savedCatalogRows() {
  const db = fixture.database.sqlite;
  return {
    accounts: db.prepare("SELECT * FROM endfield_binding_accounts ORDER BY account_id").all(),
    roles: db
      .prepare("SELECT * FROM endfield_binding_roles ORDER BY provider, server_id, role_id")
      .all(),
    receipts: db.prepare("SELECT * FROM endfield_binding_flow_receipts ORDER BY flow_key").all(),
    binding: fixture.storedBinding(),
  };
}

describe("saved official accounts", () => {
  it("keeps two Skland accounts and one Skport account and matches a verified UID without role overlap", async () => {
    const a = await authorize([talosRole, wulingRole], {
      officialUid: "  verified-a  ",
      cred: "cred-a",
    });
    const b = await authorize([thirdRole], { officialUid: "verified-b", cred: "cred-b" });
    const c = await authorize([talosRole], {
      provider: "skport",
      officialUid: "verified-a",
      cred: "cred-c",
    });
    expect(new Set([a, b, c]).size).toBe(3);
    const listed = await catalog();
    expect(listed.roles[0]).toMatchObject({
      accountId: c,
      provider: "skport",
      roleId: talosRole.roleId,
    });
    expect(listed.roles.map(({ accountId, roleId }) => [accountId, roleId])).toEqual([
      [c, talosRole.roleId],
      ...[
        [a, talosRole.roleId],
        [a, wulingRole.roleId],
        [b, thirdRole.roleId],
      ].sort(([left], [right]) => left.localeCompare(right)),
    ]);
    expect(listed.binding).toMatchObject({ roleId: talosRole.roleId, bindingVersion: 3 });
    expect(storedAccount(a)?.official_uid).toBe("verified-a");

    const replacement = { ...wulingRole, roleId: "replaced-role" };
    expect(await authorize([replacement], { officialUid: "verified-a", cred: "new-a" })).toBe(a);
    const refreshed = await catalog();
    expect(refreshed.binding).toMatchObject({ roleId: replacement.roleId, bindingVersion: 4 });
    expect(refreshed.roles.map(({ accountId, roleId }) => [accountId, roleId])).toEqual([
      [a, replacement.roleId],
      [b, thirdRole.roleId],
      [c, talosRole.roleId],
    ]);
    expect((await catalog()).roles).toEqual(refreshed.roles);
  });

  it("backfills an overlap match and keeps its account token on code-only reauthorization", async () => {
    const account = await authorize([talosRole, wulingRole], {}, "owner", "code");
    expect(storedAccount(account)?.official_uid).toBeNull();
    expect(
      await authorize([wulingRole, talosRole], {
        officialUid: "verified-a",
        accountToken: "account-token-a",
      }),
    ).toBe(account);

    expect(
      await authorize([wulingRole, talosRole], { cred: "new-code-cred" }, "owner", "code"),
    ).toBe(account);
    const saved = storedAccount(account)!;
    expect(saved.official_uid).toBe("verified-a");
    expect(
      await decryptSecret(String(saved.account_token_enc), testAuthConfig.BETTER_AUTH_SECRET),
    ).toBe("account-token-a");
    expect(fixture.storedBinding()).toMatchObject({
      binding_version: 3,
      account_token_enc: saved.account_token_enc,
    });
  });

  it("retains both accounts and pending flows on contradictory or ambiguous account identity", async () => {
    await authorize([talosRole], { officialUid: "verified-a" });
    await authorize([wulingRole], { officialUid: "verified-b" });

    const before = savedCatalogRows();
    for (const [roles, uid] of [
      [[talosRole], "contradiction"],
      [[wulingRole], "verified-a"],
      [[talosRole, wulingRole], undefined],
    ] as const) {
      const flow = await fixture.startFlow("owner", [...roles], uid ? "token" : "code", {
        officialUid: uid,
      });
      const count = pending.size;
      await fixture.expectError(
        await fixture.selectRole(flow, roles[0]),
        409,
        "ENDFIELD_ACCOUNT_IDENTITY_CONFLICT",
      );
      expect(savedCatalogRows()).toEqual(before);
      expect(pending.size).toBe(count);
    }
  });
});

describe("catalog hydration and refresh", () => {
  it("hydrates a historical active account lazily and keeps its selection version", async () => {
    const a = await authorize([talosRole], { cred: "cred-a" });
    fixture.database.sqlite
      .prepare("UPDATE endfield_binding_accounts SET catalog_synced_at = NULL")
      .run();
    fixture.external.mockClear();
    serveCatalogs({ "cred-a": () => endfieldCatalogResponse([talosRole, wulingRole]) });
    expect(await catalog()).toMatchObject({
      catalogSynced: true,
      needsReauth: false,
      binding: { roleId: talosRole.roleId, bindingVersion: 1 },
      roles: [
        { roleId: talosRole.roleId, accountId: a },
        { roleId: wulingRole.roleId, accountId: a },
      ],
    });
    await catalog();
    expect(fixture.external).toHaveBeenCalledOnce();
  });

  it.each(["migration backfill", "active runtime fallback", "inactive runtime fallback"])(
    "signs a historical catalog read with the preserved v3 role device via %s",
    async (source) => {
      const migration = "0043_endfield_multi_binding.sql";
      const database = createTestDatabase(migrations.filter((file) => file < migration));
      try {
        const historical = createEndfieldHttpFixture(pending, undefined, database);
        const { sqlite } = database;
        const oldProfile = '{"version":1,"deviceId":"historical-device"}';
        const preservedDeviceId = "preserved-historical-device-123456";
        const roleProfile = JSON.stringify(createEndfieldDeviceProfile(preservedDeviceId), null, 2);
        const secret = testAuthConfig.BETTER_AUTH_SECRET;
        sqlite
          .prepare(
            `INSERT INTO endfield_bindings (uid, provider, server_id, role_id, cred_enc, token_enc, device_profile)
           VALUES ('owner', 'skland', ?, ?, ?, ?, ?)`,
          )
          .run(
            talosRole.serverId,
            talosRole.roleId,
            await encryptSecret("historical-cred", secret),
            await encryptSecret("historical-signing-token", secret),
            oldProfile,
          );
        sqlite
          .prepare(
            `INSERT INTO endfield_role_device_profiles (role_id, device_profile, updated_at)
           VALUES (?, ?, '2025-01-01')`,
          )
          .run(talosRole.roleId, roleProfile);
        const selectProfile = sqlite.prepare(
          "SELECT * FROM endfield_role_device_profiles WHERE role_id = ?",
        );
        const originalProfile = selectProfile.get(talosRole.roleId);
        applyMigrations(sqlite, [migration]);
        const accountId = String(historical.storedBinding()?.account_id);
        if (source !== "migration backfill") {
          // Reproduce a database already migrated with the v1 account profile.
          sqlite.prepare("UPDATE endfield_binding_accounts SET device_profile = ?").run(oldProfile);
        } else {
          expect(
            sqlite.prepare("SELECT device_profile FROM endfield_binding_accounts").get(),
          ).toEqual({ device_profile: roleProfile });
        }

        const inactive = source === "inactive runtime fallback";
        if (inactive) {
          const flow = await historical.startFlow("owner", [wulingRole], "code", {
            provider: "skport",
          });
          expect((await historical.selectRole(flow, wulingRole)).status).toBe(200);
          historical.external.mockClear();
        }
        historical.external.mockResolvedValueOnce(endfieldCatalogResponse([talosRole]));
        const response = inactive
          ? await historical.post(`${base}/roles/refresh`, JSON.stringify({ accountId }))
          : await historical.request(`${base}/roles`);
        expect(response.status).toBe(200);
        expect(historical.external).toHaveBeenCalledOnce();
        const [input, init] = historical.external.mock.calls[0]!;
        const signed = new Request(input, init);
        const path = "/api/v1/game/player/binding";
        expect(new URL(signed.url).pathname).toBe(path);
        expect(signed.headers.get("x-deviceid")).toBe(preservedDeviceId);
        expect(signed.headers.get("sign")).toBe(
          await getSignature(
            path,
            signed.headers.get("timestamp")!,
            "historical-signing-token",
            "",
            preservedDeviceId,
          ),
        );
        expect(bindingRolesResponseSchema.parse(await response.json())).toMatchObject({
          catalogSynced: true,
          binding: {
            enabled: true,
            roleId: inactive ? wulingRole.roleId : talosRole.roleId,
            bindingVersion: inactive ? 2 : 1,
          },
        });
        expect(selectProfile.get(talosRole.roleId)).toEqual(originalProfile);
      } finally {
        database.close();
      }
    },
  );

  it("keeps historical roles during an outage and records a terminal expiry on a later hydration", async () => {
    const a = await authorize([talosRole], { cred: "cred-a" });
    fixture.database.sqlite
      .prepare("UPDATE endfield_binding_accounts SET catalog_synced_at = NULL")
      .run();
    fixture.external.mockClear();
    fixture.external.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    expect(await catalog()).toMatchObject({
      catalogSynced: false,
      needsReauth: false,
      roles: [{ accountId: a, roleId: talosRole.roleId }],
    });
    expect(storedAccount(a)).toMatchObject({ revision: 1, needs_reauth: 0 });
    fixture.external.mockResolvedValueOnce(Response.json({ code: 10002 }, { status: 401 }));
    const expired = await catalog();
    expect(expired).toMatchObject({
      catalogSynced: false,
      needsReauth: true,
      roles: [{ accountId: a, roleId: talosRole.roleId, needsReauth: true }],
    });
    expect(storedAccount(a)).toMatchObject({ revision: 2, needs_reauth: 1 });
    expect(await catalog()).toEqual(expired);
    expect(fixture.external).toHaveBeenCalledTimes(2);
  });

  it("gathers three catalogs with at most two reads in flight before committing any writes", async () => {
    const a = await authorize([talosRole], { cred: "cred-a" });
    const b = await authorize([wulingRole], { cred: "cred-b" });
    const c = await authorize([thirdRole], { cred: "cred-c", provider: "skport" });
    const before = savedCatalogRows();
    let releaseFirstPair!: () => void;
    let releaseFinalAccount!: () => void;
    const firstPair = new Promise<void>((resolve) => {
      releaseFirstPair = resolve;
    });
    const finalAccount = new Promise<void>((resolve) => {
      releaseFinalAccount = resolve;
    });
    const seen: string[] = [];
    serveCatalogs(
      Object.fromEntries(
        [
          ["cred-a", talosRole],
          ["cred-b", wulingRole],
          ["cred-c", { ...thirdRole, nickname: "New Nickname", serverName: "Updated Server" }],
        ].map(([credential, role]) => [
          credential,
          async () => {
            seen.push(String(credential));
            await (credential === "cred-c" ? finalAccount : firstPair);
            return endfieldCatalogResponse([role]);
          },
        ]),
      ),
    );
    const operation = refresh();
    try {
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      releaseFirstPair();
      // The third provider is still pending after the first two complete.
      await vi.waitFor(() => expect(seen).toHaveLength(3));
      expect(savedCatalogRows()).toEqual(before);
    } finally {
      releaseFirstPair();
      releaseFinalAccount();
      await operation;
    }
    const refreshed = await operation;
    expect(new Set(seen)).toEqual(new Set(["cred-a", "cred-b", "cred-c"]));
    expect(refreshed.results).toEqual(
      expect.arrayContaining([a, b, c].map((accountId) => ({ accountId, status: "synced" }))),
    );
    expect(refreshed).toMatchObject({
      catalogSynced: true,
      needsReauth: false,
      binding: {
        roleId: thirdRole.roleId,
        bindingVersion: 3,
        nickname: "New Nickname",
        serverName: "Updated Server",
      },
      roles: [
        expect.objectContaining({ accountId: c, nickname: "New Nickname" }),
        expect.any(Object),
        expect.any(Object),
      ],
    });
    for (const accountId of [a, b, c]) {
      expect(storedAccount(accountId)?.revision).toBe(2);
    }
  });

  it.each([
    { label: "missing bindingList", entry: { appCode: "endfield" } },
    { label: "null bindingList", entry: { appCode: "endfield", bindingList: null } },
    { label: "non-array bindingList", entry: { appCode: "endfield", bindingList: {} } },
    { label: "null group", entry: { appCode: "endfield", bindingList: [null] } },
    {
      label: "non-array roles alongside a valid default",
      entry: { appCode: "endfield", bindingList: [{ roles: {}, defaultRole: talosRole }] },
    },
  ])("keeps saved roles, selection, and version with $label", async ({ entry }) => {
    const accountId = await authorize([talosRole, wulingRole], { cred: "cred-a" });
    const before = savedCatalogRows();
    serveCatalogs({
      "cred-a": () =>
        Response.json({
          code: 0,
          data: { list: [{ appCode: "endfield", bindingList: [] }, entry] },
        }),
    });

    expect(await refresh(accountId)).toMatchObject({
      results: [{ accountId, status: "unavailable" }],
      roles: [{ roleId: talosRole.roleId }, { roleId: wulingRole.roleId }],
      binding: { enabled: true, roleId: talosRole.roleId, bindingVersion: 1 },
    });
    expect(savedCatalogRows()).toEqual(before);
    expect(
      fixture.database.sqlite.prepare("SELECT version FROM endfield_binding_versions").get(),
    ).toEqual({ version: 1 });
  });

  it("rolls back catalog pruning and the version increment when clearing the selection fails", async () => {
    const accountId = await authorize([talosRole], { cred: "cred-a" });
    const { sqlite } = fixture.database;
    const before = savedCatalogRows();
    sqlite.exec(`CREATE TRIGGER reject_cleared_selection BEFORE DELETE ON endfield_bindings
      BEGIN SELECT RAISE(ABORT, 'selection reconciliation failed'); END;`);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    serveCatalogs({ "cred-a": () => endfieldCatalogResponse([]) });

    await fixture.expectError(await fixture.post(`${base}/roles/refresh`), 500, "INTERNAL_ERROR");
    expect(errorLog).toHaveBeenCalledWith(
      "request failed",
      expect.objectContaining({
        rawError: expect.objectContaining({ message: "selection reconciliation failed" }),
      }),
    );
    expect(savedCatalogRows()).toEqual(before);
    expect(sqlite.prepare("SELECT version FROM endfield_binding_versions").get()).toEqual({
      version: 1,
    });

    sqlite.exec("DROP TRIGGER reject_cleared_selection");
    expect(await refresh(accountId)).toMatchObject({
      results: [{ accountId, status: "synced" }],
      roles: [],
      binding: { bound: false, enabled: false },
    });
    expect(sqlite.prepare("SELECT version FROM endfield_binding_versions").get()).toEqual({
      version: 2,
    });
  });

  it("keeps a Skport account available for switching when its recovery grant returns HTTP 503", async () => {
    const accountId = await authorize([thirdRole], { cred: "cred-port", provider: "skport" });
    const before = storedAccount(accountId);
    fixture.external.mockClear();
    fixture.external
      .mockResolvedValueOnce(Response.json({ code: 10000 }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ code: 401 }, { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({ status: 1, msg: "Service unavailable" }, { status: 503 }),
      );

    expect(await refresh(accountId)).toMatchObject({
      results: [{ accountId, status: "unavailable" }],
      roles: [{ roleId: thirdRole.roleId, needsReauth: false }],
      needsReauth: false,
    });
    expect(fixture.external.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/v1/game/player/binding",
      "/web/v1/auth/refresh",
      "/user/oauth2/v2/grant",
    ]);
    expect(storedAccount(accountId)).toEqual(before);
    expect(storedAccount(accountId)?.needs_reauth).toBe(0);
  });

  it("reports partial failure and all-expired results while keeping complete saved roles", async () => {
    const a = await authorize([talosRole], { cred: "cred-a" }, "owner", "code");
    const b = await authorize([wulingRole], { cred: "cred-b" }, "owner", "code");
    const c = await authorize([thirdRole], { cred: "cred-c", provider: "skport" });
    fixture.external.mockClear();
    const seenA: string[] = [];
    fixture.external.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      const credential = request.headers.get("cred");
      if (credential === "cred-a") {
        seenA.push(path);
        if (path === "/web/v1/auth/refresh") {
          return Response.json({ code: 0, data: { token: "rotated-token" } });
        }
        return Response.json({ code: seenA.length === 1 ? 10000 : 10002 });
      }
      expect(path).toBe("/api/v1/game/player/binding");
      return credential === "cred-b"
        ? endfieldCatalogResponse([{ serverId: 0, roleId: "malformed" }])
        : endfieldCatalogResponse([thirdRole]);
    });

    const partial = await refresh();
    expect(seenA).toEqual([
      "/api/v1/game/player/binding",
      "/web/v1/auth/refresh",
      "/api/v1/game/player/binding",
    ]);
    expect(partial.results).toEqual(
      expect.arrayContaining([
        { accountId: a, status: "needsReauth" },
        { accountId: b, status: "unavailable" },
        { accountId: c, status: "synced" },
      ]),
    );
    expect(partial.roles).toHaveLength(3);
    expect(partial.roles.find((role) => role.accountId === a)?.needsReauth).toBe(true);
    expect(partial.binding).toMatchObject({ bindingVersion: 3, enabled: true });

    fixture.external.mockImplementation(async () => Response.json({ code: 10002 }));
    const expired = await refresh();
    expect(expired.results).toHaveLength(3);
    expect(expired.results.every((result) => result.status === "needsReauth")).toBe(true);
    expect(expired.roles.every((role) => role.needsReauth)).toBe(true);
    expect(expired.roles.map(({ roleId }) => roleId).sort()).toEqual(
      [talosRole.roleId, wulingRole.roleId, thirdRole.roleId].sort(),
    );
    expect(expired.binding).toEqual(partial.binding);
  });

  it("promotes a healthy role in the same account first, then another account, then clears the projection", async () => {
    const a = await authorize([talosRole, wulingRole], { cred: "cred-a" });
    const b = await authorize([thirdRole], { cred: "cred-b" });
    serveCatalogs({ "cred-a": () => endfieldCatalogResponse([talosRole, wulingRole]) });
    expect((await switchRole(talosRole, 2)).status).toBe(200);
    expect((await fixture.post(`${base}/disable`)).status).toBe(200);

    serveCatalogs({ "cred-a": () => endfieldCatalogResponse([wulingRole]) });
    expect((await refresh(a)).binding).toMatchObject({
      roleId: wulingRole.roleId,
      bindingVersion: 5,
      enabled: false,
    });
    serveCatalogs({ "cred-a": () => endfieldCatalogResponse([]) });
    expect((await refresh(a)).binding).toMatchObject({
      roleId: thirdRole.roleId,
      bindingVersion: 6,
      enabled: false,
    });
    serveCatalogs({ "cred-b": () => endfieldCatalogResponse([]) });
    const cleared = await refresh(b);
    expect(cleared.binding).toEqual({ bound: false, enabled: false });
    expect(cleared.roles).toEqual([]);
    expect(savedCatalogRows().accounts).toHaveLength(2);
    expect(
      fixture.database.sqlite.prepare("SELECT version FROM endfield_binding_versions").get(),
    ).toEqual({ version: 7 });
  });

  it("projects a disabled role when the only remaining account needs reauthorization", async () => {
    const a = await authorize([talosRole], { cred: "cred-a" });
    const b = await authorize([wulingRole], { cred: "cred-b" });
    serveCatalogs({
      "cred-a": () => endfieldCatalogResponse([talosRole]),
      "cred-b": () => Response.json({ code: 10002 }),
    });
    expect((await refresh(b)).results).toEqual([{ accountId: b, status: "needsReauth" }]);
    expect((await switchRole(talosRole, 2)).status).toBe(200);
    serveCatalogs({ "cred-a": () => endfieldCatalogResponse([]) });
    expect(await refresh(a)).toMatchObject({
      binding: { roleId: wulingRole.roleId, bindingVersion: 4, enabled: false },
      needsReauth: true,
      roles: [{ accountId: b, roleId: wulingRole.roleId, needsReauth: true }],
    });
  });

  it("skips a reauthorized account's stale response and commits the other account's catalog", async () => {
    const b = await authorize([thirdRole], { cred: "cred-b", provider: "skport" });
    const a = await authorize([talosRole], { cred: "cred-a", officialUid: "verified-a" });
    let release!: () => void;
    let requested = false;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    serveCatalogs({
      "cred-b": () => endfieldCatalogResponse([{ ...thirdRole, nickname: "Refreshed Third Role" }]),
      "cred-a": async () => {
        requested = true;
        await hold;
        return endfieldCatalogResponse([]);
      },
    });
    const operation = refresh();
    try {
      await vi.waitFor(() => expect(requested).toBe(true));
      expect(
        await authorize([talosRole, wulingRole], { cred: "new-a", officialUid: "verified-a" }),
      ).toBe(a);
    } finally {
      release();
      await operation;
    }
    const refreshed = await operation;
    expect(refreshed.results).toEqual([
      { accountId: a, status: "unavailable" },
      { accountId: b, status: "synced" },
    ]);
    expect(refreshed.roles).toMatchObject([
      { roleId: talosRole.roleId },
      { roleId: wulingRole.roleId },
      { roleId: thirdRole.roleId, nickname: "Refreshed Third Role" },
    ]);
    expect(refreshed.binding).toMatchObject({ roleId: talosRole.roleId, bindingVersion: 3 });
  });

  it("rejects a foreign account target and distinguishes empty POST bodies from malformed JSON", async () => {
    const foreign = await authorize([thirdRole], { cred: "neighbor" }, "neighbor");
    fixture.external.mockClear();
    await fixture.expectError(
      await fixture.request(`${base}/roles/refresh`, { accountId: foreign }),
      404,
      "ENDFIELD_ACCOUNT_NOT_FOUND",
    );
    await fixture.expectError(
      await fixture.post(`${base}/roles/refresh`, "{"),
      422,
      "VALIDATION_ERROR",
    );
    expect((await refresh()).results).toEqual([]);
    expect(fixture.external).not.toHaveBeenCalled();
  });
});

describe("official role selection", () => {
  it("uses the selected account's signed profile, handles same-role idempotency, and re-enables a disabled role", async () => {
    const a = await authorize([talosRole, wulingRole], { cred: "cred-a" });
    const b = await authorize([thirdRole], {
      provider: "skport",
      cred: "cred-b",
      deviceId: portProfile,
      accountToken: "second-account-token",
    });
    await authorize([{ ...thirdRole, roleId: "neighbor-role" }], {}, "neighbor");
    fixture.external.mockClear();
    const upstream: string[][] = [];
    fixture.external.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/v1/game/player/binding");
      expect(request.headers.get("sign")).toBeTruthy();
      const cred = request.headers.get("cred")!;
      upstream.push([url.hostname, cred, request.headers.get("x-deviceid")!]);
      return endfieldCatalogResponse(cred === "cred-a" ? [talosRole, wulingRole] : [thirdRole]);
    });

    await fixture.expectError(
      await switchRole({ ...thirdRole, roleId: "neighbor-role" }, 2),
      404,
      "ENDFIELD_ROLE_NOT_FOUND",
    );
    await fixture.expectError(
      await switchRole(talosRole, 1),
      409,
      "ENDFIELD_BINDING_VERSION_CONFLICT",
    );
    expect(upstream).toEqual([]);
    const selected = await switchRole(wulingRole, 2);
    expect(selected.status).toBe(200);
    expect(selected.headers.get("cache-control")).toBe("private, no-store");
    expect(await selected.json()).toMatchObject({
      binding: { bindingVersion: 3, roleId: wulingRole.roleId, provider: "skland" },
      roles: [{ accountId: a, roleId: wulingRole.roleId }, expect.any(Object), expect.any(Object)],
    });
    expect(await (await switchRole(wulingRole, 3)).json()).toMatchObject({
      binding: { bindingVersion: 3 },
    });
    expect(upstream).toHaveLength(1);

    expect((await fixture.post(`${base}/disable`)).status).toBe(200);
    expect(await (await switchRole(wulingRole, 4)).json()).toMatchObject({
      binding: { bindingVersion: 5, enabled: true },
    });
    expect(await (await switchRole(thirdRole, 5, "skport")).json()).toMatchObject({
      binding: { bindingVersion: 6, roleId: thirdRole.roleId, provider: "skport" },
    });
    expect(upstream[2]).toEqual(["zonai.skport.com", "cred-b", portProfile]);
    const { account_id, cred_enc, token_enc, account_token_enc, device_profile } =
      storedAccount(b)!;
    expect(fixture.storedBinding()).toMatchObject({
      account_id,
      cred_enc,
      token_enc,
      account_token_enc,
      device_profile,
    });
  });

  it("rejects a competing switch with the same expected version at commit", async () => {
    await authorize([talosRole, wulingRole, thirdRole], { cred: "cred-a" });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    serveCatalogs({
      "cred-a": async () => {
        if (++requests === 1) {
          await hold;
        }
        return endfieldCatalogResponse([talosRole, wulingRole, thirdRole]);
      },
    });
    const first = switchRole(wulingRole, 1);
    try {
      await vi.waitFor(() => expect(requests).toBe(1));
      const winner = await switchRole(thirdRole, 1);
      expect(winner.status).toBe(200);
      expect(await winner.json()).toMatchObject({
        binding: { roleId: thirdRole.roleId, bindingVersion: 2 },
      });
    } finally {
      release();
    }
    await fixture.expectError(await first, 409, "ENDFIELD_BINDING_VERSION_CONFLICT");
    expect(fixture.storedBinding()).toMatchObject({
      role_id: thirdRole.roleId,
      binding_version: 2,
    });
  });

  it("marks a rejected target as needing authorization and skips verification for an already-expired account", async () => {
    const a = await authorize([talosRole], { cred: "cred-a" });
    await authorize([wulingRole], { cred: "cred-b" });
    fixture.external.mockClear();
    serveCatalogs({ "cred-a": () => Response.json({ code: 10002 }) });
    const active = fixture.storedBinding();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await fixture.expectError(
        await switchRole(talosRole, 2),
        409,
        "ENDFIELD_ACCOUNT_REAUTH_REQUIRED",
      );
    }
    expect(fixture.external).toHaveBeenCalledOnce();
    expect(storedAccount(a)).toMatchObject({ needs_reauth: 1, revision: 2 });
    expect(fixture.storedBinding()).toEqual(active);
  });

  it("keeps selection on unavailable verification and prunes a missing role only after a complete response", async () => {
    const a = await authorize([talosRole, wulingRole], { cred: "cred-a" });
    const active = fixture.storedBinding();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    serveCatalogs({ "cred-a": () => endfieldCatalogResponse([talosRole, { roleId: "invalid" }]) });
    await fixture.expectError(
      await switchRole(wulingRole, 1),
      502,
      "ENDFIELD_ROLE_CATALOG_UNAVAILABLE",
    );
    expect(errorLog).toHaveBeenCalled();
    expect((await catalog()).roles.map(({ roleId }) => roleId)).toEqual([
      talosRole.roleId,
      wulingRole.roleId,
    ]);

    serveCatalogs({ "cred-a": () => endfieldCatalogResponse([talosRole]) });
    await fixture.expectError(await switchRole(wulingRole, 1), 404, "ENDFIELD_ROLE_NOT_FOUND");
    expect((await catalog()).roles.map(({ roleId }) => roleId)).toEqual([talosRole.roleId]);
    expect(fixture.storedBinding()).toEqual(active);
    expect(storedAccount(a)?.revision).toBe(2);
  });
});

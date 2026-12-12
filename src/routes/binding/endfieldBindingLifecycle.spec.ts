import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decryptSecret } from "@/lib/crypto";
import { formatPublicUid, readSessionUser } from "@/repositories/users";
import { testAuthConfig } from "@/test/fixtures/auth";
import {
  createEndfieldHttpFixture,
  endfieldCatalogResponse,
  type EndfieldHttpFixture,
  talosRole,
  wulingRole,
  deviceId,
  position,
} from "@/test/fixtures/endfieldHttp";

const boundary = vi.hoisted(() => ({
  pending: new Map<string, { value: unknown; expiresAt: number }>(),
  rejectDelete: false,
}));

// Substitute lookup data while keeping the official-marks application service real.
vi.mock("@/services/official/officialMarkerHashToPointId.json", () => ({
  default: { "mark-a": "point-a", "mark-b": "point-b" },
}));

vi.mock("@upstash/redis", () => ({
  Redis: class {
    async set(key: string, value: string, options: { ex: number }) {
      boundary.pending.set(key, {
        value: JSON.parse(value),
        expiresAt: Date.now() + options.ex * 1000,
      });
      return "OK";
    }
    async get(key: string) {
      const record = boundary.pending.get(key);
      return record && record.expiresAt > Date.now() ? record.value : null;
    }
    async del(key: string) {
      if (boundary.rejectDelete) {
        throw new Error("Redis delete unavailable");
      }
      return Number(boundary.pending.delete(key));
    }
  },
}));
let fixture: EndfieldHttpFixture;
let background: Promise<unknown>[];
beforeEach(() => {
  boundary.rejectDelete = false;
  background = [];
  fixture = createEndfieldHttpFixture(boundary.pending, {
    waitUntil: (task) => {
      background.push(task);
    },
    passThroughOnException() {},
    props: {},
  });
});
afterEach(async () => {
  await Promise.all(background);
  fixture.database.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("binding ownership and lifecycle through HTTP", () => {
  it("rejects status reconciliation under a different account with the same binding version", async () => {
    await fixture.bind();
    await fixture.bind("neighbor", wulingRole);
    const owner = await readSessionUser(fixture.database.db, "owner");
    const uid = formatPublicUid(owner.uidNumber, owner.uidSuffix);
    const status = (account: string) =>
      fixture.request("/binding/v1/endfield/status", undefined, account, {
        "x-oem-expected-uid": uid,
      });
    const changed = await status("neighbor");
    expect(changed.status).toBe(409);
    expect(changed.headers.get("cache-control")).toBe("private, no-store");
    const error = await changed.json();
    expect(error).toMatchObject({ code: "ENDFIELD_BINDING_ACCOUNT_MISMATCH" });
    expect(error).not.toHaveProperty("binding");
    expect(error).not.toHaveProperty("details");
    expect(error).not.toHaveProperty("error.details");
    expect(await (await status("owner")).json()).toMatchObject({
      binding: { roleId: talosRole.roleId, bindingVersion: 1 },
    });
    await fixture.expectError(await status(""), 401, "SESSION_REQUIRED");
  });

  it("switches warmed locator and sync reads to a newly selected role", async () => {
    await fixture.bind();
    expect((await fixture.request("/locator/position")).status).toBe(200);
    fixture.upstreamMaps([{ id: "old-role-mark", isUserMarked: true }]);
    expect((await fixture.request("/sync/v1/official")).status).toBe(200);
    await fixture.bind("owner", wulingRole);
    const newPosition = { ...position, pos: { x: 700, y: 0, z: 100 }, levelId: "wuling-factory" };
    fixture.positionFetch.mockImplementation(async (request) => {
      expect(Object.fromEntries(new URL(request.url).searchParams)).toEqual({
        roleId: "wuling-role",
        serverId: "2",
      });
      return Response.json({ code: 0, data: newPosition });
    });
    const located = await fixture.request("/locator/position?binding=1");
    expect(located.status).toBe(200);
    expect(await located.json()).toMatchObject({
      data: newPosition,
      binding: { roleId: "wuling-role", serverId: 2 },
    });
    fixture.external.mockImplementation(async (url) => {
      const target = new URL(String(url));
      expect(target.searchParams.get("roleId")).toBe("wuling-role");
      expect(target.searchParams.get("serverId")).toBe("2");
      return Response.json({ code: 0, data: [{ id: "new-role-mark", isUserMarked: true }] });
    });
    const synced = await fixture.request("/sync/v1/official");
    expect(synced.status).toBe(200);
    expect(await synced.json()).toMatchObject({
      markedIds: ["new-role-mark"],
      binding: { roleId: "wuling-role", serverId: 2 },
    });
    expect(fixture.storedBinding()).toMatchObject({
      role_id: "wuling-role",
      server_id: 2,
      status: "enabled",
    });
  });

  it("keeps the current binding and pending selection when the provider rejects a new account token", async () => {
    await fixture.bind();
    const previous = fixture.storedBinding();
    const flowId = await fixture.startFlow("owner", [wulingRole]);
    fixture.external.mockResolvedValueOnce(
      Response.json({ status: 1, msg: "Account token rejected" }),
    );
    await fixture.expectError(
      await fixture.request("/binding/v1/endfield/exchange-token", {
        provider: "skland",
        token: "rejected-account-token",
        deviceId,
      }),
      401,
      "ENDFIELD_AUTH_REJECTED",
    );
    expect(fixture.storedBinding()).toEqual(previous);
    expect((await fixture.selectRole(flowId, wulingRole)).status).toBe(200);
    expect(fixture.storedBinding()).toMatchObject({ role_id: "wuling-role", status: "enabled" });
  });

  it("leaves the current binding usable when a replacement flow expires", async () => {
    await fixture.bind();
    const previous = fixture.storedBinding();
    const flowId = await fixture.startFlow("owner", [wulingRole]);
    const expiresAt = Math.max(...[...boundary.pending.values()].map((record) => record.expiresAt));
    vi.spyOn(Date, "now").mockReturnValue(expiresAt + 1);
    await fixture.expectError(
      await fixture.selectRole(flowId, wulingRole),
      410,
      "ENDFIELD_BINDING_FLOW_EXPIRED",
    );
    expect(fixture.storedBinding()).toEqual(previous);
    const response = await fixture.request("/locator/position?binding=1");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: position,
      binding: { enabled: true, roleId: "talos-role", serverId: 1 },
    });
  });

  it("binds only an offered role for the signed-in owner and consumes that owner's flow", async () => {
    const flowId = await fixture.startFlow();
    await fixture.expectError(
      await fixture.selectRole(flowId, wulingRole, "neighbor"),
      410,
      "ENDFIELD_BINDING_FLOW_EXPIRED",
    );
    await fixture.expectError(
      await fixture.selectRole(flowId, { ...wulingRole, serverId: 1 }),
      404,
      "ENDFIELD_ROLE_NOT_FOUND",
    );
    expect(fixture.storedBinding()).toBeUndefined();
    expect(fixture.storedBinding("neighbor")).toBeUndefined();

    const selected = await fixture.selectRole(flowId, wulingRole);
    expect(selected.status).toBe(200);
    expect(await selected.json()).toEqual({
      ok: true,
      binding: {
        bound: true,
        enabled: true,
        provider: "skland",
        serverId: 2,
        roleId: "wuling-role",
        bindingVersion: 1,
        nickname: "Wuling Explorer",
        serverName: "Wuling",
        updatedAt: expect.any(String),
      },
    });
    const stored = fixture.storedBinding()!;
    expect(stored).toMatchObject({
      uid: "owner",
      role_id: "wuling-role",
      server_id: 2,
      status: "enabled",
      account_token_enc: null,
    });
    expect(await decryptSecret(String(stored.cred_enc), testAuthConfig.BETTER_AUTH_SECRET)).toBe(
      "player-credential",
    );
    expect(await decryptSecret(String(stored.token_enc), testAuthConfig.BETTER_AUTH_SECRET)).toBe(
      "player-signing-token",
    );
    await fixture.expectError(
      await fixture.selectRole(flowId),
      410,
      "ENDFIELD_BINDING_FLOW_EXPIRED",
    );
    expect(fixture.storedBinding()).toEqual(stored);
    const roles = await fixture.request("/binding/v1/endfield/roles");
    expect(roles.status).toBe(200);
    expect(roles.headers.get("cache-control")).toBe("private, no-store");
    expect(await roles.json()).toMatchObject({
      binding: { bindingVersion: 1, roleId: wulingRole.roleId },
      roles: [
        { roleId: wulingRole.roleId, accountId: stored.account_id },
        { roleId: talosRole.roleId, accountId: stored.account_id },
      ],
      catalogSynced: true,
      needsReauth: false,
    });
  });

  it("keeps one receipt when simultaneous confirmations race and Redis deletion fails", async () => {
    const flow = await fixture.startFlow();
    const [flowKey] = boundary.pending.keys();
    fixture.database.sqlite
      .prepare("INSERT INTO endfield_binding_flow_receipts VALUES ('expired', 'owner', ?)")
      .run(Date.now() - 1);
    boundary.rejectDelete = true;
    const started = Date.now();
    const responses = await Promise.all([fixture.selectRole(flow), fixture.selectRole(flow)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 410]);
    await fixture.expectError(
      responses.find((response) => response.status === 410)!,
      410,
      "ENDFIELD_BINDING_FLOW_EXPIRED",
    );
    expect(fixture.storedBinding()).toMatchObject({ binding_version: 1 });
    expect(boundary.pending.has(flowKey)).toBe(true);
    const [receipt] = fixture.database.sqlite
      .prepare("SELECT flow_key, expires_at FROM endfield_binding_flow_receipts")
      .all();
    expect(receipt.flow_key).toBe(flowKey);
    expect(receipt.expires_at).toBeGreaterThanOrEqual(started + 15 * 60 * 1000);
    expect(receipt.expires_at).toBeLessThanOrEqual(Date.now() + 15 * 60 * 1000);

    expect((await fixture.post("/binding/v1/endfield/unlink")).status).toBe(200);
    await fixture.expectError(await fixture.selectRole(flow), 410, "ENDFIELD_BINDING_FLOW_EXPIRED");
    expect(fixture.storedBinding()).toBeUndefined();
    expect(
      fixture.database.sqlite.prepare("SELECT flow_key FROM endfield_binding_flow_receipts").all(),
    ).toEqual([{ flow_key: flowKey }]);
  });

  it("retains the selection counter through unlink and same-role rebind", async () => {
    const path = "/binding/v1/endfield/unlink";
    await fixture.bind();
    const before = fixture.storedBinding();
    for (const payload of [
      "{",
      "null",
      '{"accountId":"some-account"}',
      '{"roleId":"talos-role"}',
    ]) {
      await fixture.expectError(await fixture.post(path, payload), 422, "VALIDATION_ERROR");
    }
    expect(fixture.storedBinding()).toEqual(before);
    expect((await fixture.post(path)).status).toBe(200);
    expect((await fixture.post(path, "{}")).status).toBe(200);
    const emptyCatalog = await fixture.request("/binding/v1/endfield/roles");
    expect(await emptyCatalog.json()).toEqual({
      binding: { bound: false, enabled: false },
      roles: [],
      catalogSynced: true,
      needsReauth: false,
    });
    expect(
      fixture.database.sqlite.prepare("SELECT version FROM endfield_binding_versions").get(),
    ).toEqual({ version: 2 });
    await fixture.bind();
    expect(fixture.storedBinding()).toMatchObject({
      binding_version: 3,
      role_id: talosRole.roleId,
    });
    expect(fixture.storedBinding()?.account_id).not.toBe(before?.account_id);
  });

  it.each(["disable", "unlink"])(
    "%s immediately revokes warmed position and official-mark access without affecting another owner",
    async (action) => {
      await fixture.bind("neighbor", wulingRole);
      await fixture.bind();
      expect((await fixture.request("/locator/position")).status).toBe(200);
      fixture.upstreamMaps();
      expect((await fixture.request("/sync/v1/official")).status).toBe(200);
      expect((await fixture.request("/locator/position", undefined, "neighbor")).status).toBe(200);

      const changed = await fixture.request(`/binding/v1/endfield/${action}`, {});
      expect(changed.status).toBe(200);
      expect(await changed.json()).toMatchObject({
        ok: true,
        binding: { bound: action === "disable", enabled: false },
      });
      if (action === "disable") {
        expect(fixture.storedBinding()).toMatchObject({
          role_id: "talos-role",
          status: "disabled",
        });
      } else {
        expect(fixture.storedBinding()).toBeUndefined();
      }
      const status = action === "disable" ? 409 : 404;
      const code =
        action === "disable" ? "ENDFIELD_BINDING_DISABLED" : "ENDFIELD_BINDING_NOT_FOUND";
      for (const path of ["/locator/position", "/sync/v1/official"]) {
        await fixture.expectError(await fixture.request(path), status, code);
      }
      await fixture.expectError(await fixture.request("/locator/agree-policy", {}), status, code);
      expect(
        await (await fixture.request("/locator/position", undefined, "neighbor")).json(),
      ).toEqual({
        data: position,
      });
      expect(fixture.storedBinding("neighbor")).toMatchObject({
        role_id: "wuling-role",
        status: "enabled",
      });

      await fixture.bind("owner", wulingRole);
      const newPosition = { ...position, pos: { x: -12, y: 0, z: 200 }, levelId: "wuling-valley" };
      fixture.positionFetch.mockResolvedValueOnce(Response.json({ code: 0, data: newPosition }));
      const rebound = await fixture.request("/locator/position?binding=1");
      expect(rebound.status).toBe(200);
      expect(await rebound.json()).toMatchObject({
        data: newPosition,
        binding: { bound: true, enabled: true, roleId: "wuling-role", serverId: 2 },
      });
      expect(fixture.storedBinding()).toMatchObject({ role_id: "wuling-role", status: "enabled" });
    },
  );
});

describe("locator policy authorization through HTTP", () => {
  it("reports provider consent failures without losing the binding and allows a later retry", async () => {
    await fixture.bind();
    const previous = fixture.storedBinding();
    fixture.external.mockResolvedValueOnce(
      Response.json({ code: 401, message: "Consent rejected" }),
    );
    await fixture.expectError(
      await fixture.request("/locator/agree-policy", {}),
      401,
      "ENDFIELD_CREDENTIAL_REJECTED",
    );
    expect(fixture.storedBinding()).toEqual(previous);
    fixture.external.mockImplementation(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe("/web/v1/game/endfield/map/agree-policy");
      expect(JSON.parse(String(init?.body))).toEqual({ roleId: "talos-role", serverId: "1" });
      return Response.json({ code: 0 });
    });
    const retried = await fixture.request("/locator/agree-policy", {});
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({
      ok: true,
      binding: { enabled: true, roleId: "talos-role" },
    });
    expect(fixture.storedBinding()).toEqual(previous);
  });

  it("rejects each mismatched target field before contacting the provider", async () => {
    await fixture.bind();
    await fixture.bind("neighbor", wulingRole);
    const previous = fixture.storedBinding();
    fixture.external.mockClear();
    for (const payload of [
      { roleId: "wuling-role" },
      { serverId: 2 },
      { provider: "skport" },
      { bindingVersion: 2 },
    ]) {
      await fixture.expectError(
        await fixture.request("/locator/agree-policy", payload),
        409,
        "ENDFIELD_BINDING_MISMATCH",
      );
    }
    expect(fixture.external).not.toHaveBeenCalled();
    expect(fixture.storedBinding()).toEqual(previous);
    expect(fixture.storedBinding("neighbor")).toMatchObject({
      role_id: "wuling-role",
      status: "enabled",
    });
  });

  it("rejects a truncated policy target without calling the provider", async () => {
    await fixture.bind();
    fixture.external.mockClear().mockResolvedValueOnce(Response.json({ code: 0 }));

    await fixture.expectError(
      await fixture.post("/locator/agree-policy", '{"bindingVersion":'),
      422,
      "VALIDATION_ERROR",
    );
    expect(fixture.external).not.toHaveBeenCalled();
    expect((await fixture.post("/locator/agree-policy")).status).toBe(200);
    expect(fixture.external).toHaveBeenCalledOnce();
  });

  it("authorizes the owner's selected role with its stored credentials and returns a public summary", async () => {
    await fixture.bind("owner", wulingRole);
    const previous = fixture.storedBinding();
    fixture.external.mockImplementation(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe("/web/v1/game/endfield/map/agree-policy");
      expect(JSON.parse(String(init?.body))).toEqual({ roleId: "wuling-role", serverId: "2" });
      expect(new Headers(init?.headers).get("cred")).toBe("player-credential");
      return Response.json({ code: 0 });
    });
    const response = await fixture.request("/locator/agree-policy", {
      provider: "skland",
      roleId: "wuling-role",
      serverId: "2",
      bindingVersion: 1,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      binding: {
        bound: true,
        enabled: true,
        provider: "skland",
        serverId: 2,
        roleId: "wuling-role",
        bindingVersion: 1,
        nickname: "Wuling Explorer",
        serverName: "Wuling",
        updatedAt: expect.any(String),
      },
    });
    expect(fixture.storedBinding()).toEqual(previous);
  });

  it("preserves an explicit heatmap opt-out through older policy clients and notice-only requests", async () => {
    await fixture.bind();
    fixture.external.mockImplementation(async () => Response.json({ code: 0 }));
    const initial = await fixture.request("/locator/agree-policy", {
      heatmapEnabled: false,
      heatmapRevision: 0,
      noticeVersion: "first",
    });
    expect(initial.status).toBe(200);
    const saved = await fixture.request("/locator/heatmap-preference");
    expect(saved.status).toBe(200);
    const preference = await saved.json();
    expect(preference).toMatchObject({ enabled: false, revision: 1, noticeVersion: "first" });
    for (const result of [
      await fixture.post("/locator/agree-policy"),
      await fixture.request("/locator/agree-policy", { noticeVersion: "later" }),
    ]) {
      expect(result.status).toBe(200);
    }
    expect(await (await fixture.request("/locator/heatmap-preference")).json()).toEqual(preference);
  });

  it("reports a binding change when consent completes after the user selects another role", async () => {
    await fixture.bind();
    const replacement = await fixture.startFlow("owner", [wulingRole]);
    let markConsentStarted!: () => void;
    let finishConsent!: (response: Response) => void;
    const consentStarted = new Promise<void>((resolve) => {
      markConsentStarted = resolve;
    });
    const consentResult = new Promise<Response>((resolve) => {
      finishConsent = resolve;
    });
    fixture.external.mockClear().mockImplementationOnce(async () => {
      markConsentStarted();
      return consentResult;
    });
    const pending = fixture.request("/locator/agree-policy", {
      provider: "skland",
      serverId: 1,
      roleId: "talos-role",
      bindingVersion: 1,
    });
    await consentStarted;
    try {
      expect((await fixture.selectRole(replacement, wulingRole)).status).toBe(200);
    } finally {
      finishConsent(Response.json({ code: 0 }));
    }
    await fixture.expectError(await pending, 409, "ENDFIELD_BINDING_MISMATCH");
    expect(fixture.external).toHaveBeenCalledOnce();
    expect(fixture.storedBinding()).toMatchObject({
      role_id: wulingRole.roleId,
      binding_version: 2,
    });
  });

  it("checks missing and disabled bindings before validation of consent target fields", async () => {
    await fixture.expectError(
      await fixture.request("/locator/agree-policy", { provider: false }),
      404,
      "ENDFIELD_BINDING_NOT_FOUND",
    );
    await fixture.bind();
    expect((await fixture.request("/binding/v1/endfield/disable", {})).status).toBe(200);
    fixture.external.mockClear();
    await fixture.expectError(
      await fixture.request("/locator/agree-policy", { bindingVersion: 0 }),
      409,
      "ENDFIELD_BINDING_DISABLED",
    );
    expect(fixture.external).not.toHaveBeenCalled();
  });
});

describe("private locator access through HTTP", () => {
  it("issues a private socket ticket with position and rejects tampered or expired tickets before upgrade", async () => {
    await fixture.bind();
    const response = await fixture.request("/locator/position?socket_ticket=1&binding=true");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const result = (await response.json()) as { socketTicket: string };
    expect(result).toEqual({
      data: position,
      socketTicket: expect.stringMatching(/^v2\./),
      binding: {
        bound: true,
        enabled: true,
        provider: "skland",
        serverId: 1,
        roleId: "talos-role",
        bindingVersion: 1,
        nickname: "Talos Explorer",
        serverName: "Talos",
        updatedAt: expect.any(String),
      },
    });
    await fixture.expectError(
      await fixture.request("/locator/position-stream"),
      426,
      "WEBSOCKET_REQUIRED",
    );
    const middle = Math.floor(result.socketTicket.length / 2);
    const changedTicket =
      result.socketTicket.slice(0, middle) +
      (result.socketTicket[middle] === "A" ? "B" : "A") +
      result.socketTicket.slice(middle + 1);
    for (const ticket of ["", "invalid-ticket", changedTicket]) {
      await fixture.expectError(
        await fixture.request(
          `/locator/position-stream?ticket=${encodeURIComponent(ticket)}`,
          undefined,
          "owner",
          { upgrade: "websocket" },
        ),
        401,
        "LOCATOR_SOCKET_TICKET_INVALID",
      );
    }
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60 * 1000);
    await fixture.expectError(
      await fixture.request(
        `/locator/position-stream?ticket=${encodeURIComponent(result.socketTicket)}`,
        undefined,
        "",
        { upgrade: "websocket" },
      ),
      401,
      "LOCATOR_SOCKET_TICKET_INVALID",
    );
    expect(fixture.storedBinding()).toMatchObject({ role_id: "talos-role", status: "enabled" });
  });

  it.each([
    { action: "switch", status: 409, code: "ENDFIELD_BINDING_MISMATCH", reason: "binding changed" },
    {
      action: "disable",
      status: 409,
      code: "ENDFIELD_BINDING_DISABLED",
      reason: "binding changed",
    },
    {
      action: "unlink",
      status: 404,
      code: "ENDFIELD_BINDING_NOT_FOUND",
      reason: "locator stream unavailable",
    },
    { action: "rebind", status: 409, code: "ENDFIELD_BINDING_MISMATCH", reason: "binding changed" },
  ])(
    "rejects a previously issued v2 ticket on stream admission after $action",
    async ({ action, status, code, reason }) => {
      if (action === "switch") {
        const replacement = await fixture.startFlow("owner", [wulingRole], "code", {
          provider: "skport",
        });
        expect((await fixture.selectRole(replacement, wulingRole)).status).toBe(200);
      }
      await fixture.bind();
      const initial = await fixture.request("/locator/position?socket_ticket=1");
      expect(initial.status).toBe(200);
      const { socketTicket } = await initial.json<{ socketTicket: string }>();
      expect(socketTicket).toMatch(/^v2\./);

      if (action === "switch") {
        fixture.external.mockResolvedValueOnce(endfieldCatalogResponse([wulingRole]));
        expect(
          (
            await fixture.request("/binding/v1/endfield/switch-role", {
              provider: "skport",
              serverId: wulingRole.serverId,
              roleId: wulingRole.roleId,
              expectedVersion: 2,
            })
          ).status,
        ).toBe(200);
        // An invalid historical profile would normally trigger fingerprinting and repair.
        fixture.database.sqlite
          .exec(`UPDATE endfield_binding_accounts SET device_profile = '{"version":1}'
          WHERE provider = 'skport';
          UPDATE endfield_bindings SET device_profile = NULL WHERE provider = 'skport';
          DELETE FROM endfield_role_device_profiles WHERE role_id = 'wuling-role';`);
      } else {
        const operation = action === "rebind" ? "unlink" : action;
        expect((await fixture.request(`/binding/v1/endfield/${operation}`, {})).status).toBe(200);
        if (action === "rebind") {
          await fixture.bind();
          expect(fixture.storedBinding()).toMatchObject({
            role_id: talosRole.roleId,
            binding_version: 3,
          });
        }
      }

      const { sqlite } = fixture.database;
      const accounts = sqlite.prepare(
        "SELECT * FROM endfield_binding_accounts ORDER BY account_id",
      );
      const profiles = sqlite.prepare(
        "SELECT * FROM endfield_role_device_profiles ORDER BY role_id",
      );
      const saved = {
        binding: fixture.storedBinding(),
        accounts: accounts.all(),
        profiles: profiles.all(),
      };
      fixture.external.mockClear();
      const streamLog = vi.spyOn(console, "log").mockImplementation(() => {});
      const server = {
        accept: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        send: vi.fn<(frame: string) => void>(),
        close: vi.fn(),
      };
      vi.stubGlobal(
        "WebSocketPair",
        class {
          0 = {};
          1 = server;
        },
      );
      // Node cannot construct a 101 Response. The Worker lifecycle suite uses native upgrades.
      vi.stubGlobal(
        "Response",
        class extends Response {
          constructor(body?: BodyInit | null, init?: ResponseInit) {
            super(body, init?.status === 101 ? { ...init, status: 200 } : init);
            if (init?.status === 101) {
              Object.defineProperty(this, "status", { value: 101 });
            }
          }
        },
      );
      const upgraded = await fixture.request(
        `/locator/position-stream?ticket=${encodeURIComponent(socketTicket)}`,
        undefined,
        "",
        { upgrade: "websocket" },
      );
      expect(upgraded.status).toBe(101);
      await Promise.all(background);
      expect(server.send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
        { type: "status", status: "connecting" },
        expect.objectContaining({
          type: "error",
          error: expect.objectContaining({ status, code }),
        }),
      ]);
      expect(server.close).toHaveBeenCalledExactlyOnceWith(1008, reason);
      if (action === "switch") {
        expect(streamLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "locator.position_stream",
            closeReason: "binding-changed",
          }),
        );
      }
      expect(fixture.external).not.toHaveBeenCalled();
      expect({
        binding: fixture.storedBinding(),
        accounts: accounts.all(),
        profiles: profiles.all(),
      }).toEqual(saved);
    },
  );

  it("keeps cached positions scoped to the authenticated owner and supports query-token clients", async () => {
    await fixture.bind();
    await fixture.bind("neighbor", wulingRole);
    const neighborPosition = {
      ...position,
      pos: { x: 900, y: 10, z: 250 },
      levelId: "wuling-city",
    };
    fixture.positionFetch.mockImplementation(async (request) => {
      expect(request.headers.get("cred")).toBe("player-credential");
      return Response.json({
        code: 0,
        data:
          new URL(request.url).searchParams.get("roleId") === "talos-role"
            ? position
            : neighborPosition,
      });
    });
    const ownerToken = fixture.sessions.get("owner")!.headers.authorization.slice(7);
    const queryClient = await fixture.request(
      `/locator/position?access_token=${ownerToken}`,
      undefined,
      "",
    );
    expect(queryClient.status).toBe(200);
    expect(queryClient.headers.get("cache-control")).toBe("private, no-store");
    expect(await queryClient.json()).toEqual({ data: position });
    const neighbor = await fixture.request(
      "/locator/position?includeBinding=true",
      undefined,
      "neighbor",
    );
    expect(neighbor.status).toBe(200);
    expect(await neighbor.json()).toMatchObject({
      data: neighborPosition,
      binding: { roleId: "wuling-role", serverId: 2 },
    });
    const neighborToken = fixture.sessions.get("neighbor")!.headers.authorization.slice(7);
    // The authenticated header takes precedence over the query token, even when
    // that token belongs to another owner with an already-warmed position cache.
    const headerClient = await fixture.request(`/locator/position?access_token=${neighborToken}`);
    expect(headerClient.status).toBe(200);
    expect(headerClient.headers.get("x-locator-cache")).toBe("fresh");
    expect(await headerClient.json()).toEqual({ data: position });
  });

  it("requires a session and an enabled binding before exposing progress, position, or policy authorization", async () => {
    await fixture.bind();
    fixture.external.mockClear();
    for (const [path, payload] of [
      ["/binding/v1/endfield/status", undefined],
      ["/binding/v1/endfield/disable", {}],
      ["/binding/v1/endfield/unlink", {}],
      ["/sync/v1/official", undefined],
      ["/locator/position?socket_ticket=1", undefined],
      ["/locator/agree-policy", {}],
    ] as const) {
      await fixture.expectError(await fixture.request(path, payload, ""), 401, "SESSION_REQUIRED");
    }
    for (const [path, payload] of [
      ["/sync/v1/official", undefined],
      ["/locator/position?socket_ticket=1", undefined],
      ["/locator/agree-policy", {}],
    ] as const) {
      await fixture.expectError(
        await fixture.request(path, payload, "neighbor"),
        404,
        "ENDFIELD_BINDING_NOT_FOUND",
      );
    }
    expect(fixture.external).not.toHaveBeenCalled();
    expect(fixture.positionFetch).not.toHaveBeenCalled();
    expect(fixture.storedBinding()).toMatchObject({ role_id: "talos-role", status: "enabled" });
    expect(fixture.storedBinding("neighbor")).toBeUndefined();
  });
});

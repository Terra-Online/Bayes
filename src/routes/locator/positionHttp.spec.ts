import { Hono, type ExecutionContext } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { encryptSecret } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { onAppError } from "@/middleware/error-handler";
import { requestIdMiddleware } from "@/middleware/request-id";
import { saveBinding, saveRoleDeviceProfile } from "@/repositories/binding/repository";
import { formatPublicUid } from "@/repositories/users";
import { createAuth, runWithAuthRequest } from "@/services/auth/betterAuth";
import { serializeBrowserSessionCookie } from "@/services/auth/browserSession";
import { clearHttpHeatmapSampler } from "@/services/heatmap/sampler";
import { createEndfieldDeviceProfile } from "@/services/official/client/deviceProfile";
import {
  ENDFIELD_POSITION_HTTP_TIMEOUT_MS,
  ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS,
} from "@/services/official/client/positionSocket";
import { POSITION_CACHE_FRESH_MS } from "@/services/official/locator/cache";
import { verifyLocatorSocketTicket } from "@/services/official/locator/ticket";
import { createMockBindings } from "@/test/bindings";
import {
  createTestDatabase,
  createTestHeatmapDatabase,
  type TestDatabase,
} from "@/test/database/createTestDatabase";
import { insertAuthenticatedUser, type AuthenticatedUserFixture } from "@/test/fixtures/auth";
import type { AppEnv, Bindings } from "@/types/app";

import { createRoutes as locatorPolicyRoutes } from "./createRoutes";
import { createRoutes } from "./positionRoutes";

let database: TestDatabase;
let heatmapDb: TestDatabase | undefined;
let env: Bindings;
let owner: AuthenticatedUserFixture;
let gameFetch: ReturnType<typeof vi.fn<typeof fetch>>;
let background: Promise<unknown>[];
let app: Hono<AppEnv<{ requestId: string }>>;
let telemetry: unknown[];

const position = { pos: { x: 1, y: 0, z: 2 }, levelId: "outpost", isOnline: true, mapId: "map01" };
const nextPosition = { ...position, pos: { x: 30, y: 0, z: 40 } };
const baseTelemetry = {
  event: "locator.position",
  schemaVersion: 1,
  provider: null,
  colo: null,
  cacheState: null,
  bindingLoadMs: null,
  ticketIssueMs: null,
  upstreamHttpMs: null,
  upstreamSocketMs: null,
  recoveryMs: null,
  stages: expect.objectContaining({
    activeSelectionChecks: expect.any(Number),
    httpAttempts: expect.any(Number),
    socketAttempts: expect.any(Number),
  }),
  outcome: "ok",
  errorCode: null,
};

beforeEach(async () => {
  database = createTestDatabase();
  owner = insertAuthenticatedUser(database.sqlite, { uid: "owner" });
  env = createMockBindings({ DB: database.db }).bindings;
  await saveBinding(
    database.db,
    "owner",
    "skland",
    {
      roleId: "role",
      serverId: 1,
      nickname: "Explorer",
      serverName: "Talos",
    },
    {
      cred: await encryptSecret("credential", env.BETTER_AUTH_SECRET!),
      token: await encryptSecret("token", env.BETTER_AUTH_SECRET!),
    },
  );
  await saveRoleDeviceProfile(
    database.db,
    "role",
    createEndfieldDeviceProfile("browser-device-id-1234567890"),
  );
  gameFetch = vi.fn<typeof fetch>(() => {
    throw new Error("Unconfigured game request");
  });
  vi.stubGlobal("fetch", gameFetch);
  background = [];
  telemetry = [];
  vi.spyOn(console, "log").mockImplementation((entry) => {
    if (entry?.event === "locator.position") {
      telemetry.push(entry);
    }
  });
  app = new Hono<AppEnv<{ requestId: string }>>()
    .use("*", requestIdMiddleware)
    .onError(onAppError)
    .route("/locator", createRoutes())
    .route("/locator", locatorPolicyRoutes());
});
afterEach(async () => {
  await Promise.all(background);
  heatmapDb?.close();
  heatmapDb = undefined;
  database.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function heatmapPreference(
  method: "GET" | "PUT",
  body?: { enabled: boolean; revision: number; noticeVersion?: string; expectedUid?: string },
) {
  return runWithAuthRequest(() =>
    app.request(
      "http://localhost/locator/heatmap-preference",
      {
        method,
        headers: { ...owner.headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      env,
    ),
  );
}

it("defaults heatmap consent, isolates it to the account, and serializes conflicting edits", async () => {
  const missing = await heatmapPreference("GET");
  expect(missing.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await missing.json()).toEqual({ enabled: true, revision: 0, noticeVersion: "heatmap-v1" });
  env.HEATMAP_DEFAULT_ENABLED = "0";
  expect(await (await heatmapPreference("GET")).json()).toMatchObject({
    enabled: false,
    revision: 0,
  });
  const contenders = await Promise.all([
    heatmapPreference("PUT", { enabled: false, revision: 0, noticeVersion: "community-2026" }),
    heatmapPreference("PUT", { enabled: true, revision: 0, noticeVersion: "community-2026" }),
  ]);
  expect(contenders.map(({ status }) => status).sort()).toEqual([200, 409]);
  const saved = await contenders
    .find(({ status }) => status === 200)!
    .json<{ enabled: boolean; revision: number }>();
  expect(saved).toMatchObject({
    revision: 1,
    noticeVersion: "community-2026",
    changedAt: expect.any(String),
  });
  expect(await contenders.find(({ status }) => status === 409)!.json()).toMatchObject({
    code: "HEATMAP_PREFERENCE_CONFLICT",
    details: saved,
  });
  expect(await (await heatmapPreference("GET")).json()).toEqual(saved);
  const updated = await heatmapPreference("PUT", { enabled: !saved.enabled, revision: 1 });
  expect(await updated.json()).toMatchObject({ enabled: !saved.enabled, revision: 2 });
  const neighbor = insertAuthenticatedUser(database.sqlite, { uid: "neighbor" });
  const separate = await runWithAuthRequest(() =>
    app.request("http://localhost/locator/heatmap-preference", { headers: neighbor.headers }, env),
  );
  expect(await separate.json()).toEqual({
    enabled: false,
    revision: 0,
    noticeVersion: "heatmap-v1",
  });
  expect((await app.request("http://localhost/locator/heatmap-preference", {}, env)).status).toBe(
    401,
  );
  expect(
    database.sqlite
      .prepare("PRAGMA table_info(heatmap_preference)")
      .all()
      .map((column) => column.name),
  ).toEqual(["uid", "enabled", "revision", "changed_at", "notice_version"]);
});

it("checks the displayed account before using its heatmap revision", async () => {
  const neighbor = insertAuthenticatedUser(database.sqlite, { uid: "neighbor" });
  const neighborUid = formatPublicUid(neighbor.user.uid_number!, neighbor.user.uid_suffix);
  const read = await runWithAuthRequest(() =>
    app.request(
      "http://localhost/locator/heatmap-preference?includeUid=1",
      { headers: neighbor.headers },
      env,
    ),
  );
  expect(read.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await read.json()).toMatchObject({ uid: neighborUid, enabled: true, revision: 0 });

  // Both accounts have revision zero, but the session changed since the read.
  const stale = await heatmapPreference("PUT", {
    expectedUid: neighborUid,
    enabled: false,
    revision: 0,
  });
  expect(stale.status).toBe(409);
  const error = await stale.json();
  expect(error).toMatchObject({ code: "HEATMAP_ACCOUNT_MISMATCH" });
  expect(error).not.toHaveProperty("details");
  expect(error).not.toHaveProperty("error.details");
  expect(database.sqlite.prepare("SELECT * FROM heatmap_preference").all()).toEqual([]);

  const saved = await heatmapPreference("PUT", {
    expectedUid: formatPublicUid(owner.user.uid_number!, owner.user.uid_suffix),
    enabled: false,
    revision: 0,
  });
  expect(await saved.json()).toMatchObject({ enabled: false, revision: 1 });
});

it("keeps a newer contribution opt-out when a stale policy form is submitted", async () => {
  const agree = (body: object) =>
    runWithAuthRequest(() =>
      app.request(
        "http://localhost/locator/agree-policy",
        {
          method: "POST",
          body: JSON.stringify(body),
          headers: { ...owner.headers, "Content-Type": "application/json" },
        },
        env,
      ),
    );
  const off = await (await heatmapPreference("PUT", { enabled: false, revision: 0 })).json();
  const stale = await agree({ heatmapEnabled: true, heatmapRevision: 0 });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "HEATMAP_PREFERENCE_CONFLICT", details: off });
  expect(gameFetch).not.toHaveBeenCalled();
  expect((await agree({ heatmapEnabled: true })).status).toBe(422);

  gameFetch.mockImplementation(async () => Response.json({ code: 0, data: {} }));
  expect((await agree({ noticeVersion: "heatmap-v1" })).status).toBe(200);
  expect(await (await heatmapPreference("GET")).json()).toEqual(off);
  expect((await agree({ heatmapEnabled: true, heatmapRevision: 1 })).status).toBe(200);
  expect(await (await heatmapPreference("GET")).json()).toMatchObject({
    enabled: true,
    revision: 2,
  });
});

it("samples a fresh background refresh, skips cached and stationary positions, and signs a per-request veto into tickets", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-02T17:10:00Z"));
  heatmapDb = createTestHeatmapDatabase();
  Object.assign(env, {
    HEATMAP_DB: heatmapDb.db,
    HEATMAP_INGEST_ENABLED: "1",
    HEATMAP_RECEIPT_SECRET: "test-heatmap-receipt-secret",
  });
  const deck = {
    pos: { x: -50, y: 2.41, z: -8 },
    levelId: "base01_lv001",
    isOnline: true,
    mapId: "base01",
  };
  gameFetch.mockImplementation(async () => Response.json({ code: 0, data: deck }));
  const vetoed = await request("?socket_ticket=1&heatmap=0");
  const ticket = (await vetoed.json<{ socketTicket: string }>()).socketTicket;
  expect(await verifyLocatorSocketTicket(env, ticket)).toMatchObject({ heatmapVeto: true });
  expect((await request()).headers.get("x-locator-cache")).toBe("fresh");
  expect(background).toHaveLength(0);
  vi.setSystemTime(Date.now() + POSITION_CACHE_FRESH_MS + 1);
  expect((await request()).headers.get("x-locator-cache")).toBe("stale");
  await Promise.all(background);
  expect(heatmapDb.sqlite.prepare("SELECT scene, cx, cz, n FROM hm_cell").all()).toEqual([
    { scene: "base01_lv001", cx: -25, cz: -4, n: 1 },
  ]);
  const admissions = () =>
    heatmapDb!.queries.filter(({ sql }) => sql.includes("INSERT INTO hm_admit"));
  expect(admissions()).toHaveLength(1);
  vi.setSystemTime(Date.now() + 10_010);
  expect((await request()).headers.get("x-locator-cache")).toBe("miss");
  await Promise.all(background);
  expect(admissions()).toHaveLength(1);

  vi.setSystemTime(Date.now() + 11_000);
  let markReady!: () => void;
  let releaseUpstream!: (response: Response) => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const upstream = new Promise<Response>((resolve) => {
    releaseUpstream = resolve;
  });
  gameFetch.mockImplementationOnce(() => {
    markReady();
    return upstream;
  });
  const pending = request();
  await ready;
  expect((await heatmapPreference("PUT", { enabled: false, revision: 0 })).status).toBe(200);
  vi.setSystemTime(Date.now() + 1);
  expect((await heatmapPreference("PUT", { enabled: true, revision: 1 })).status).toBe(200);
  vi.setSystemTime(Date.now() + 1);
  releaseUpstream(Response.json({ code: 0, data: { ...deck, pos: { ...deck.pos, x: -25 } } }));
  expect((await pending).status).toBe(200);
  await Promise.all(background);
  expect(admissions()).toHaveLength(1);

  vi.setSystemTime(Date.now() + POSITION_CACHE_FRESH_MS + 1);
  let refreshStarted!: () => void;
  let finishRefresh!: (response: Response) => void;
  const refreshing = new Promise<void>((resolve) => {
    refreshStarted = resolve;
  });
  const refresh = new Promise<Response>((resolve) => {
    finishRefresh = resolve;
  });
  gameFetch.mockImplementationOnce(() => {
    refreshStarted();
    return refresh;
  });
  expect((await request()).headers.get("x-locator-cache")).toBe("stale");
  await refreshing;
  // Explicit socket stop clears pending HTTP observations for this account.
  clearHttpHeatmapSampler(env.DB, owner.user.uid);
  finishRefresh(Response.json({ code: 0, data: { ...deck, pos: { ...deck.pos, x: -10 } } }));
  await Promise.all(background);
  expect(admissions()).toHaveLength(1);
});

it.each([
  { HEATMAP_INGEST_ENABLED: undefined },
  { HEATMAP_RECEIPT_SECRET: undefined },
  { HEATMAP_DB: undefined },
  { HEATMAP_DEFAULT_ENABLED: "0" },
])("stops a warm HTTP sampler when collection becomes ineligible with %o", async (settings) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  heatmapDb = createTestHeatmapDatabase();
  env.HEATMAP_DB = heatmapDb.db;
  env.HEATMAP_INGEST_ENABLED = "1";
  env.HEATMAP_RECEIPT_SECRET = "test-heatmap-receipt-secret";
  const move = async (x: number) => {
    const data = {
      pos: { x, y: 2.41, z: -7 },
      levelId: "base01_lv001",
      isOnline: true,
      mapId: "base01",
    };
    gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data }));
    expect(await (await request()).json()).toMatchObject({ data });
    await Promise.all(background);
  };
  await move(-49);
  const cells = heatmapDb.sqlite.prepare("SELECT cx, n FROM hm_cell");
  expect(cells.all()).toEqual([{ cx: -25, n: 1 }]);
  vi.setSystemTime(Date.now() + 11_000);
  Object.assign(env, settings);
  await move(-47);
  expect(cells.all()).toEqual([{ cx: -25, n: 1 }]);
});

it("serves a fresh locator response when heatmap storage fails, and logs only an aggregate count", async () => {
  heatmapDb = createTestHeatmapDatabase();
  Object.assign(env, {
    HEATMAP_DB: heatmapDb.db,
    HEATMAP_INGEST_ENABLED: "1",
    HEATMAP_RECEIPT_SECRET: "test-heatmap-receipt-secret",
  });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  heatmapDb.hooks.beforeQuery = () => {
    throw new Error("Database details that include synthetic sensitive values");
  };
  const deck = {
    pos: { x: -50, y: 2.41, z: -8 },
    levelId: "base01_lv001",
    isOnline: true,
    mapId: "base01",
  };
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: deck }));
  const response = await request();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: deck });
  await Promise.all(background);
  expect(warning.mock.calls).toEqual([
    ["heatmap operation failures", { operation: "ingest", count: 1 }],
  ]);
});

async function request(
  query = "",
  options: {
    authenticated?: boolean;
    headers?: HeadersInit;
    colo?: string;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const ctx: ExecutionContext = {
    waitUntil: (promise) => {
      background.push(promise);
    },
    passThroughOnException() {},
    props: {},
  };
  const raw = new Request(`http://localhost/locator/position${query}`, {
    headers: options.authenticated === false ? undefined : (options.headers ?? owner.headers),
    signal: options.signal,
  });
  Object.defineProperty(raw, "cf", { value: { colo: options.colo, city: "private city" } });
  return runWithAuthRequest(() => app.request(raw, undefined, env, ctx));
}

async function replaceActiveBinding() {
  await saveBinding(
    database.db,
    "owner",
    "skport",
    {
      roleId: "replacement-role",
      serverId: 2,
      nickname: "Explorer",
      serverName: "Wuling",
    },
    {
      cred: await encryptSecret("replacement-credential", env.BETTER_AUTH_SECRET!),
      token: await encryptSecret("replacement-token", env.BETTER_AUTH_SECRET!),
    },
    createEndfieldDeviceProfile("other-browser-device-1234"),
  );
}

it("serves a stale position while the game is pending, then serves the completed refresh privately", async () => {
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: position }));
  const cold = await request();
  expect(cold.status).toBe(200);
  expect(cold.headers.get("x-locator-cache")).toBe("miss");
  expect(await cold.json()).toEqual({ data: position });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + POSITION_CACHE_FRESH_MS + 1);
  let releaseGameRefresh!: (value: Response) => void;
  gameFetch.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      releaseGameRefresh = resolve;
    }),
  );
  const controller = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const stale = await Promise.race([
      request("?binding=1&socket_ticket=1&expectedBindingVersion=1", { signal: controller.signal }),
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(
          () => reject(new Error("Stale read blocked behind game refresh")),
          1500,
        );
      }),
    ]);
    expect(stale.status).toBe(200);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");
    expect(stale.headers.get("x-locator-cache")).toBe("stale");
    const staleBody = await stale.json<{ socketTicket: string }>();
    expect(staleBody).toMatchObject({
      data: position,
      binding: { roleId: "role", bindingVersion: 1 },
      socketTicket: expect.stringMatching(/^v2\./),
    });
    await expect(verifyLocatorSocketTicket(env, staleBody.socketTicket)).resolves.toMatchObject({
      bindingVersion: 1,
    });
    controller.abort();
    releaseGameRefresh(Response.json({ code: 0, data: nextPosition }));
    await Promise.all(background);
    expect(telemetry).toHaveLength(2);
    expect(telemetry[1]).toEqual({
      ...baseTelemetry,
      provider: "skland",
      cacheState: "stale",
      bindingLoadMs: 0,
      ticketIssueMs: 0,
    });
    const fresh = await request();
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("x-locator-cache")).toBe("fresh");
    expect(await fresh.json()).toEqual({ data: nextPosition });
    expect(
      database.sqlite
        .prepare("SELECT role_id, status FROM endfield_bindings WHERE uid = 'owner'")
        .get(),
    ).toMatchObject({ role_id: "role", status: "enabled" });
  } finally {
    // Unblock teardown even when an assertion fails while the provider is held.
    clearTimeout(deadline);
    releaseGameRefresh(Response.json({ code: 0, data: nextPosition }));
  }
});

it("keeps the last position and binding after background failure and refreshes on a later request", async () => {
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: position }));
  expect((await request()).status).toBe(200);
  const before = database.sqlite.prepare("SELECT * FROM endfield_bindings").get();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + POSITION_CACHE_FRESH_MS + 1);
  // Exhaust both HTTP and socket-grant fallback so this exercises a failed refresh.
  gameFetch
    .mockResolvedValueOnce(Response.json({ code: 1 }, { status: 503 }))
    .mockResolvedValueOnce(new Response("gateway unavailable", { status: 502 }));
  const stale = await request();
  expect(stale.status).toBe(200);
  expect(await stale.json()).toEqual({ data: position });
  await Promise.all(background);
  expect(database.sqlite.prepare("SELECT * FROM endfield_bindings").get()).toEqual(before);
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: nextPosition }));
  const retry = await request();
  expect(retry.headers.get("x-locator-cache")).toBe("stale");
  expect(await retry.json()).toEqual({ data: position });
  await Promise.all(background);
  const recovered = await request();
  expect(recovered.headers.get("x-locator-cache")).toBe("fresh");
  expect(await recovered.json()).toEqual({ data: nextPosition });
  expect(database.sqlite.prepare("SELECT * FROM endfield_bindings").get()).toEqual(before);
});

it("checks the tab's account before fetching, sampling, or issuing a ticket from a warm cache", async () => {
  heatmapDb = createTestHeatmapDatabase();
  Object.assign(env, {
    HEATMAP_DB: heatmapDb.db,
    HEATMAP_INGEST_ENABLED: "1",
    HEATMAP_RECEIPT_SECRET: "test-heatmap-receipt-secret",
  });
  const neighbor = insertAuthenticatedUser(database.sqlite, { uid: "neighbor" });
  const staleUid = formatPublicUid(neighbor.user.uid_number!, neighbor.user.uid_suffix);
  const currentUid = formatPublicUid(owner.user.uid_number!, owner.user.uid_suffix);
  const cookie = await serializeBrowserSessionCookie(createAuth(env), {
    token: owner.headers.authorization.slice(7),
    expiresAt: new Date(Date.now() + 60_000),
  });
  const read = (uid: string, query = "") =>
    request(`?binding=1&socket_ticket=1${query}`, {
      headers: { cookie: cookie.split(";")[0], "x-oem-expected-uid": uid },
    });
  const mismatch = async (response: Response) => {
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const code = "ENDFIELD_BINDING_ACCOUNT_MISMATCH";
    const error = await response.json();
    expect(error).toMatchObject({ code });
    for (const key of ["data", "binding", "socketTicket", "details", "error.details"]) {
      expect(error).not.toHaveProperty(key);
    }
    expect(JSON.stringify(error)).not.toContain(staleUid);
    expect(JSON.stringify(error)).not.toContain(currentUid);
    expect(telemetry.at(-1)).toEqual({ ...baseTelemetry, outcome: "error", errorCode: code });
  };

  await mismatch(await read(staleUid));
  expect(gameFetch).not.toHaveBeenCalled();
  expect(background).toHaveLength(0);
  expect(heatmapDb.queries).toHaveLength(0);

  const deck = {
    ...position,
    pos: { x: -50, y: 2.41, z: -8 },
    levelId: "base01_lv001",
    mapId: "base01",
  };
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: deck }));
  const allowed = await read(currentUid);
  expect(allowed.status).toBe(200);
  const result = await allowed.json<{ socketTicket: string }>();
  expect(result).toMatchObject({ data: deck, binding: { bindingVersion: 1 } });
  expect(await verifyLocatorSocketTicket(env, result.socketTicket)).toMatchObject({ uid: "owner" });
  await Promise.all(background);
  expect(heatmapDb.sqlite.prepare("SELECT n FROM hm_cell").all()).toEqual([{ n: 1 }]);

  await mismatch(await read(staleUid, "&expectedBindingVersion=1"));
  expect(gameFetch).toHaveBeenCalledOnce();
});

it("requires the declared version before cache access and issues a pinned ticket from a fresh hit", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: position }));
  expect((await request()).headers.get("x-locator-cache")).toBe("miss");

  const fresh = await request("?expectedBindingVersion=1&binding=1&socket_ticket=1", {
    colo: "HKG",
  });
  expect(fresh.status).toBe(200);
  expect(fresh.headers.get("x-locator-cache")).toBe("fresh");
  const body = await fresh.json<{ socketTicket: string }>();
  expect(body).toMatchObject({ data: position, binding: { roleId: "role", bindingVersion: 1 } });
  await expect(verifyLocatorSocketTicket(env, body.socketTicket)).resolves.toEqual({
    uid: "owner",
    provider: "skland",
    serverId: 1,
    roleId: "role",
    bindingVersion: 1,
  });

  const mismatch = await request("?expectedBindingVersion=2&socket_ticket=1");
  expect(mismatch.status).toBe(409);
  expect(await mismatch.json()).toMatchObject({ code: "ENDFIELD_BINDING_MISMATCH" });
  expect(gameFetch).toHaveBeenCalledOnce();
  expect(background).toEqual([]);
  expect(telemetry).toEqual([
    {
      ...baseTelemetry,
      provider: "skland",
      cacheState: "miss",
      bindingLoadMs: 0,
      upstreamHttpMs: 0,
    },
    {
      ...baseTelemetry,
      provider: "skland",
      colo: "HKG",
      cacheState: "fresh",
      bindingLoadMs: 0,
      ticketIssueMs: 0,
    },
    {
      ...baseTelemetry,
      bindingLoadMs: 0,
      outcome: "error",
      errorCode: "ENDFIELD_BINDING_MISMATCH",
    },
  ]);
});

it("logs early authentication and strict version validation failures without accessing position data", async () => {
  expect(
    (await request("?expectedBindingVersion=0", { authenticated: false, colo: "HKG" })).status,
  ).toBe(401);
  for (const value of ["0", "-1", "abc", "1.5", "1e0", "9007199254740992"]) {
    const response = await request(`?expectedBindingVersion=${value}`, { colo: "private-city" });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "VALIDATION_ERROR" });
  }
  expect(gameFetch).not.toHaveBeenCalled();
  expect(telemetry).toEqual([
    { ...baseTelemetry, colo: "HKG", outcome: "error", errorCode: "SESSION_REQUIRED" },
    ...Array.from({ length: 6 }, () => ({
      ...baseTelemetry,
      outcome: "error",
      errorCode: "VALIDATION_ERROR",
    })),
  ]);
});

it("discards an upstream read and skips ticket issuance when another caller switches roles", async () => {
  gameFetch.mockImplementationOnce(async (url) => {
    expect(new URL(String(url)).searchParams.get("roleId")).toBe("role");
    await replaceActiveBinding();
    return Response.json({ code: 0, data: position });
  });
  const response = await request("?expectedBindingVersion=1&binding=1&socket_ticket=1");
  expect(response.status).toBe(409);
  const payload = await response.json();
  expect(payload).toMatchObject({ code: "ENDFIELD_BINDING_MISMATCH" });
  expect(payload).not.toHaveProperty("data");
  expect(payload).not.toHaveProperty("socketTicket");
  expect(telemetry).toEqual([
    {
      ...baseTelemetry,
      provider: "skland",
      cacheState: "miss",
      bindingLoadMs: expect.any(Number),
      upstreamHttpMs: expect.any(Number),
      outcome: "error",
      errorCode: "ENDFIELD_BINDING_MISMATCH",
    },
  ]);
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: nextPosition }));
  const next = await request("?expectedBindingVersion=2&binding=1");
  expect(next.status).toBe(200);
  expect(next.headers.get("x-locator-cache")).toBe("miss");
  expect(await next.json()).toMatchObject({
    data: nextPosition,
    binding: { provider: "skport", roleId: "replacement-role", bindingVersion: 2 },
  });
});

it("discards a fresh position and ticket if the active role changes during ticket issuance", async () => {
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: position }));
  expect((await request()).status).toBe(200);
  let releaseTicket!: () => void;
  const holdTicket = new Promise<void>((resolve) => {
    releaseTicket = resolve;
  });
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  const ticketEncryption = vi
    .spyOn(crypto.subtle, "encrypt")
    .mockImplementationOnce(async (...args) => {
      await holdTicket;
      return encrypt(...args);
    });

  const pending = request("?expectedBindingVersion=1&binding=1&socket_ticket=1");
  try {
    await vi.waitFor(() => expect(ticketEncryption).toHaveBeenCalledOnce());
    await replaceActiveBinding();
  } finally {
    releaseTicket();
    await pending;
  }
  const response = await pending;
  expect(response.status).toBe(409);
  const body = await response.json();
  expect(body).toMatchObject({ code: "ENDFIELD_BINDING_MISMATCH" });
  expect(body).not.toHaveProperty("data");
  expect(body).not.toHaveProperty("socketTicket");
  expect(telemetry.at(-1)).toMatchObject({ cacheState: "fresh", outcome: "error" });
  expect(gameFetch).toHaveBeenCalledOnce();
});

it("rechecks the active role without rereading credentials or caching position refusals", async () => {
  database.queries.length = 0;
  gameFetch
    .mockResolvedValueOnce(Response.json({ code: 1006 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: position }));
  const refused = await request("?binding=1&socket_ticket=1");
  expect(refused.status).toBe(401);
  expect(await refused.json()).toMatchObject({
    code: "ENDFIELD_POSITION_UNAVAILABLE",
    details: { upstreamCode: 1006 },
  });
  expect(gameFetch).toHaveBeenCalledTimes(1);
  const retry = await request("?binding=1&socket_ticket=1");
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({
    data: position,
    binding: { enabled: true, nickname: "Explorer", serverName: "Talos", bindingVersion: 1 },
    socketTicket: expect.any(String),
  });
  expect(gameFetch).toHaveBeenCalledTimes(2);
  // One selection check on rejection, then before and after issuing the ticket.
  const checks = database.queries.filter(({ sql }) =>
    sql.trim().endsWith("FROM endfield_bindings WHERE uid = ?1"),
  );
  expect(checks).toHaveLength(3);
  for (const { sql } of checks) {
    expect(sql).not.toMatch(/\*|_enc\b|device_profile/);
  }
});

it("reports a binding mismatch when the old role's terminal 401 arrives after a switch", async () => {
  gameFetch.mockImplementationOnce(async () => {
    await replaceActiveBinding();
    return Response.json({ code: 10002 }, { status: 401 });
  });
  const response = await request("?expectedBindingVersion=1&socket_ticket=1");
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "ENDFIELD_BINDING_MISMATCH" });
  expect(gameFetch).toHaveBeenCalledOnce();
});

it("sums foreground HTTP and socket attempts around a single credential recovery", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const attempted: string[] = [];
  gameFetch.mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    attempted.push(path);
    switch (attempted.length) {
      case 1:
        now += 3;
        return Response.json({ code: 1 }, { status: 503 });
      case 2:
        now += 5;
        return Response.json({ code: 401, message: "private provider failure" }, { status: 401 });
      case 3:
        now += 7;
        return Response.json({ code: 0, data: { cred: "new-credential", token: "new-token" } });
      case 4:
        expect(new Headers(init?.headers).get("cred")).toBe("new-credential");
        now += 11;
        return Response.json({ code: 1 }, { status: 503 });
      case 5:
        now += 13;
        return Response.json({ code: 1 }, { status: 503 });
      default:
        throw new Error("Unexpected retry");
    }
  });
  const response = await request("?expectedBindingVersion=1&socket_ticket=1");
  expect(response.status).toBe(502);
  expect(attempted).toEqual([
    "/web/v1/game/endfield/map/me/position",
    "/api/v1/websocket/token",
    "/web/v1/auth/refresh",
    "/web/v1/game/endfield/map/me/position",
    "/api/v1/websocket/token",
  ]);
  expect(telemetry).toEqual([
    {
      ...baseTelemetry,
      provider: "skland",
      cacheState: "miss",
      bindingLoadMs: 0,
      upstreamHttpMs: 14,
      upstreamSocketMs: 18,
      recoveryMs: 7,
      stages: {
        activeSelectionChecks: 1,
        activeSelectionMs: 0,
        httpAttempts: 2,
        socketAttempts: 2,
        socketTokenMs: 18,
        socketUpgradeMs: null,
        socketAuthAckAfterUpgradeMs: null,
        socketFirstPositionAfterUpgradeMs: null,
      },
      outcome: "error",
      errorCode: "ENDFIELD_POSITION_UPSTREAM_UNAVAILABLE",
    },
  ]);
});

it("returns 504 and records both elapsed deadlines when the HTTP and socket upstreams time out", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  let startHttp!: () => void;
  let startSocket!: () => void;
  const httpStarted = new Promise<void>((resolve) => {
    startHttp = resolve;
  });
  const socketStarted = new Promise<void>((resolve) => {
    startSocket = resolve;
  });
  gameFetch
    .mockImplementationOnce(() => {
      startHttp();
      return new Promise(() => {});
    })
    .mockImplementationOnce(() => {
      startSocket();
      return new Promise(() => {});
    });
  const pending = request("?socket_ticket=1");
  await httpStarted;
  await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_HTTP_TIMEOUT_MS);
  await socketStarted;
  await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS);
  const response = await pending;
  expect(response.status).toBe(504);
  expect(await response.json()).toMatchObject({ code: "ENDFIELD_POSITION_UPSTREAM_UNAVAILABLE" });
  expect(telemetry).toEqual([
    {
      ...baseTelemetry,
      provider: "skland",
      cacheState: "miss",
      bindingLoadMs: 0,
      upstreamHttpMs: ENDFIELD_POSITION_HTTP_TIMEOUT_MS,
      upstreamSocketMs: ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS,
      stages: expect.objectContaining({
        activeSelectionChecks: 1,
        httpAttempts: 1,
        socketAttempts: 1,
        socketTokenMs: ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS,
        socketUpgradeMs: null,
      }),
      outcome: "error",
      errorCode: "ENDFIELD_POSITION_UPSTREAM_UNAVAILABLE",
    },
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

it("records a foreground abort without retrying or including the abort reason", async () => {
  const controller = new AbortController();
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  gameFetch.mockImplementationOnce(() => {
    controller.abort(new Error("private abort reason"));
    return new Promise(() => {});
  });
  await request("?socket_ticket=1", { signal: controller.signal });
  expect(gameFetch).toHaveBeenCalledOnce();
  expect(telemetry).toEqual([
    {
      ...baseTelemetry,
      provider: "skland",
      cacheState: "miss",
      bindingLoadMs: 0,
      upstreamHttpMs: 0,
      outcome: "aborted",
      errorCode: "ABORTED",
    },
  ]);
});

const recoveryPaths = [
  "/web/v1/auth/refresh",
  "/user/oauth2/v2/grant",
  "/web/v1/user/auth/generate_cred_by_code",
];
it.each(recoveryPaths)(
  "aborts a foreground position read while %s is pending",
  async (blockedPath) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const controller = new AbortController();
    const attempted: string[] = [];
    let providerSignal: AbortSignal | null | undefined;
    let releaseProvider!: (response: Response) => void;
    const providerResponse = new Promise<Response>((resolve) => {
      releaseProvider = resolve;
    });
    let timedOut: ReturnType<typeof setTimeout> | undefined;
    database.sqlite
      .prepare("UPDATE endfield_binding_accounts SET account_token_enc = ?")
      .run(await encryptSecret("account-token", env.BETTER_AUTH_SECRET!));
    gameFetch.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      attempted.push(path);
      if (path === blockedPath) {
        providerSignal = init?.signal;
        return new Promise<Response>((resolve, reject) => {
          const abort = () => reject(providerSignal?.reason);
          providerSignal?.addEventListener("abort", abort, { once: true });
          void providerResponse.then((response) => {
            providerSignal?.removeEventListener("abort", abort);
            resolve(response);
          });
        });
      }
      switch (path) {
        case "/web/v1/game/endfield/map/me/position":
          return Response.json({ code: 10000 }, { status: 401 });
        case "/web/v1/auth/refresh":
          return Response.json({ code: 401 }, { status: 401 });
        case "/user/oauth2/v2/grant":
          return Response.json({ status: 0, data: { code: "grant" } });
        default:
          throw new Error("Unexpected retry after the foreground abort");
      }
    });

    const pending = request("?socket_ticket=1", { signal: controller.signal });
    try {
      await vi.waitFor(() => expect(attempted).toContain(blockedPath));
      controller.abort();
      const response = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timedOut = setTimeout(
            () => reject(new Error("Position waited for the aborted provider request")),
            1000,
          );
        }),
      ]);
      expect(response.status).not.toBe(502);
      expect(providerSignal?.aborted).toBe(true);
      expect(telemetry).toEqual([
        expect.objectContaining({ outcome: "aborted", errorCode: "ABORTED" }),
      ]);
      expect(attempted).toEqual([
        "/web/v1/game/endfield/map/me/position",
        ...recoveryPaths.slice(0, recoveryPaths.indexOf(blockedPath) + 1),
      ]);
    } finally {
      clearTimeout(timedOut);
      releaseProvider(Response.json({ code: 0, data: {} }));
      await pending;
    }
  },
);

it("aborts immediately while recovery's active-selection D1 read is pending", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const controller = new AbortController();
  const attempted: string[] = [];
  let holdStarted!: () => void;
  const recoveryReadStarted = new Promise<void>((resolve) => {
    holdStarted = resolve;
  });
  let released = false;
  let releaseD1!: () => void;
  const holdD1 = new Promise<void>((resolve) => {
    releaseD1 = () => {
      released = true;
      resolve();
    };
  });

  gameFetch.mockImplementation(async (input) => {
    attempted.push(new URL(String(input)).pathname);
    return Response.json({ code: 10000 }, { status: 401 });
  });

  // First D1 read is getBindingWithStoredDeviceProfile (JOIN); second D1 read inside
  // recoverBindingCredentials is getBinding ("SELECT * FROM endfield_bindings WHERE uid = ?1").
  const prepare = env.DB.prepare.bind(env.DB);
  let heldOnce = false;
  vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
    const stmt = prepare(sql);
    if (!heldOnce && sql.trim() === "SELECT * FROM endfield_bindings WHERE uid = ?1") {
      heldOnce = true;
      const originalBind = stmt.bind.bind(stmt);
      stmt.bind = (...values: unknown[]) => {
        const bound = originalBind(...values);
        const originalFirst = bound.first.bind(bound);
        bound.first = (async <T = unknown>() => {
          holdStarted();
          await holdD1;
          return originalFirst<T>();
        }) as typeof bound.first;
        return bound;
      };
    }
    return stmt;
  });

  const pending = request("?socket_ticket=1", { signal: controller.signal });
  let timedOut: ReturnType<typeof setTimeout> | undefined;
  try {
    await recoveryReadStarted;
    controller.abort();
    const settledBeforeRelease = await Promise.race([
      pending.then(() => released),
      new Promise<never>((_, reject) => {
        timedOut = setTimeout(
          () => reject(new Error("Position waited for held recovery D1 read")),
          1000,
        );
      }),
    ]);
    expect(settledBeforeRelease).toBe(false);
    expect(attempted).toEqual(["/web/v1/game/endfield/map/me/position"]);
    expect(telemetry).toEqual([
      expect.objectContaining({
        provider: "skland",
        cacheState: "miss",
        outcome: "aborted",
        errorCode: "ABORTED",
      }),
    ]);
  } finally {
    clearTimeout(timedOut);
    releaseD1();
    await pending;
  }
});

it("does not trigger device-profile repair after an aborted initial binding read settles", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  database.sqlite.exec(`UPDATE endfield_binding_accounts SET device_profile = NULL;
    UPDATE endfield_bindings SET device_profile = NULL;
    DELETE FROM endfield_role_device_profiles;`);
  const controller = new AbortController();
  let initialReadEntered!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    initialReadEntered = resolve;
  });
  let releaseInitialRead!: () => void;
  const holdInitialRead = new Promise<void>((resolve) => {
    releaseInitialRead = resolve;
  });
  const prepare = env.DB.prepare.bind(env.DB);
  let heldInitial = false;
  vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
    const stmt = prepare(sql);
    if (!heldInitial && sql.includes("LEFT JOIN endfield_binding_accounts")) {
      heldInitial = true;
      const originalBind = stmt.bind.bind(stmt);
      stmt.bind = (...values: unknown[]) => {
        const bound = originalBind(...values);
        const originalFirst = bound.first.bind(bound);
        bound.first = (async <T = unknown>() => {
          initialReadEntered();
          await holdInitialRead;
          return originalFirst<T>();
        }) as typeof bound.first;
        return bound;
      };
    }
    return stmt;
  });

  const pending = request("?socket_ticket=1", { signal: controller.signal });
  try {
    await readStarted;
    controller.abort();
    await pending;
    releaseInitialRead();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gameFetch).not.toHaveBeenCalled();
    expect(
      database.sqlite
        .prepare(
          "SELECT device_profile, revision FROM endfield_binding_accounts WHERE uid = 'owner'",
        )
        .get(),
    ).toEqual({ device_profile: null, revision: 1 });
    expect(database.sqlite.prepare("SELECT * FROM endfield_role_device_profiles").all()).toEqual(
      [],
    );
    expect(telemetry).toEqual([
      expect.objectContaining({
        outcome: "aborted",
        errorCode: "ABORTED",
      }),
    ]);
  } finally {
    releaseInitialRead();
    await pending;
  }
});

it("preserves caller abort over a late missing-binding mismatch", async () => {
  const controller = new AbortController();
  gameFetch.mockResolvedValueOnce(Response.json({ code: 0, data: position }));
  const prepare = env.DB.prepare.bind(env.DB);
  let intercepted = false;
  vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
    const stmt = prepare(sql);
    if (!intercepted && sql.trim().endsWith("FROM endfield_bindings WHERE uid = ?1")) {
      intercepted = true;
      const originalBind = stmt.bind.bind(stmt);
      stmt.bind = (...values: unknown[]) => {
        const bound = originalBind(...values);
        bound.first = (async () => {
          controller.abort();
          return null;
        }) as typeof bound.first;
        return bound;
      };
    }
    return stmt;
  });

  const response = await request("?expectedBindingVersion=1", { signal: controller.signal });
  expect(response.status).toBe(500);
  expect(telemetry).toEqual([
    expect.objectContaining({
      provider: "skland",
      cacheState: "miss",
      outcome: "aborted",
      errorCode: "ABORTED",
    }),
  ]);
});

it("maps an unrecognized application error code to INTERNAL_ERROR in telemetry", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  gameFetch.mockRejectedValueOnce(
    new ApiError(400, "PRIVATE_PROVIDER_VALUE", "private message", { privateField: "role" }),
  );
  expect((await request()).status).toBe(400);
  expect(telemetry).toEqual([
    {
      ...baseTelemetry,
      provider: "skland",
      cacheState: "miss",
      bindingLoadMs: 0,
      upstreamHttpMs: 0,
      outcome: "error",
      errorCode: "INTERNAL_ERROR",
    },
  ]);
});

import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/errors";
import { saveBinding } from "@/repositories/binding/repository";
import type { resolveAuthIdentity } from "@/services/auth/session";
import { updateHeatmapPreference } from "@/services/heatmap/preference";
import type {
  readBindingCredentials,
  recoverBindingCredentials,
} from "@/services/official/auth/credentials";
import { bindingMismatch } from "@/services/official/auth/selection";
import type { DecryptedBinding } from "@/services/official/auth/types";
import type {
  connectEndfieldPositionSocket,
  EndfieldPositionSocketHandlers,
  EndfieldPositionTermination,
} from "@/services/official/client/positionSocket";
import { positionReconnectDelay } from "@/services/official/locator/reconnect";
import type {
  LocatorSocketTicketClaims,
  verifyLocatorSocketTicket,
} from "@/services/official/locator/ticket";
import { createMockBindings } from "@/test/bindings";
import { createTestDatabase, createTestHeatmapDatabase } from "@/test/database/createTestDatabase";
import { insertAuthenticatedUser } from "@/test/fixtures/auth";
import type { AppEnv } from "@/types/app";

const mocks = vi.hoisted(() => ({
  connect: vi.fn<typeof connectEndfieldPositionSocket>(),
  binding: vi.fn<typeof readBindingCredentials>(),
  identity: vi.fn<typeof resolveAuthIdentity>(),
  recover: vi.fn<typeof recoverBindingCredentials>(),
  verifyTicket: vi.fn<typeof verifyLocatorSocketTicket>(),
}));
vi.mock("@/services/official/client/positionSocket", () => ({
  connectEndfieldPositionSocket: mocks.connect,
}));
vi.mock("@/services/auth/session", () => ({ resolveAuthIdentity: mocks.identity }));
vi.mock("@/services/official/auth/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/official/auth/credentials")>()),
  readBindingCredentials: mocks.binding,
  recoverBindingCredentials: mocks.recover,
}));
vi.mock("@/services/official/locator/ticket", () => ({
  verifyLocatorSocketTicket: mocks.verifyTicket,
  issueLocatorSocketTicket: vi.fn(),
}));
vi.mock("@/services/official/locator/cache", () => ({
  readPositionCache: vi.fn(),
  writePositionCache: vi.fn(),
  getPositionCacheKey: () => "key",
}));

import { createRoutes } from "./positionRoutes";

class TestSocket extends EventTarget {
  accept = vi.fn();
  send = vi.fn<(message: string) => void>();
  close = vi.fn();
}

const claims: LocatorSocketTicketClaims = {
  uid: "user-1",
  provider: "skland",
  roleId: "role-1",
  serverId: 1,
  bindingVersion: 7,
};
const remoteClose: EndfieldPositionTermination = {
  kind: "remote-close",
  phase: "subscribed",
  code: 1006,
  lifetimeMs: 12_345,
};
const socketError: EndfieldPositionTermination = {
  kind: "socket-error",
  phase: "subscribed",
  code: 1011,
  lifetimeMs: 12_345,
};
const position = {
  pos: { x: 987, y: 0, z: -321 },
  levelId: "private-level",
  isOnline: true,
  mapId: "private-map",
};

describe("locator reconnection lifecycle", () => {
  let usageDatabase: ReturnType<typeof createTestDatabase>;
  let server: TestSocket;
  let context: Context<AppEnv<{ requestId: string }>>;
  let waits: Promise<unknown>[];
  let ticket: string | undefined;
  let telemetry: unknown[];
  const callbacks: EndfieldPositionSocketHandlers[] = [];

  beforeEach(() => {
    usageDatabase = createTestDatabase();
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.spyOn(Math, "random").mockReturnValue(1);
    callbacks.length = 0;
    waits = [];
    ticket = "ticket";
    telemetry = [];
    vi.spyOn(console, "log").mockImplementation((entry) => telemetry.push(entry));
    server = new TestSocket();
    vi.stubGlobal(
      "WebSocketPair",
      class {
        0 = new TestSocket();
        1 = server;
      },
    );
    vi.stubGlobal(
      "Response",
      class {
        constructor(
          _body: unknown,
          readonly init: ResponseInit,
        ) {}
      },
    );
    mocks.connect.mockReset().mockImplementation(async (_args, handlers) => {
      callbacks.push(handlers);
      return new TestSocket();
    });
    mocks.binding.mockReset().mockResolvedValue({
      binding: {
        uid: claims.uid,
        provider: claims.provider,
        role_id: claims.roleId,
        server_id: claims.serverId,
        binding_version: claims.bindingVersion,
        status: "enabled",
      },
      publicBinding: {},
      cred: "test",
      token: "test",
      deviceProfile: {},
    } as DecryptedBinding);
    mocks.identity
      .mockReset()
      .mockResolvedValue({ uid: claims.uid, email: "test@example.invalid" });
    mocks.verifyTicket.mockReset().mockResolvedValue(claims);
    mocks.recover.mockReset().mockRejectedValue(new Error("Unexpected credential recovery"));
    const raw = new Request("https://fixture.test/position-stream");
    Object.defineProperty(raw, "cf", { value: { colo: "SJC", city: "private city" } });
    context = {
      req: {
        raw,
        header: (key: string) => (key === "upgrade" ? "websocket" : undefined),
        query: (key: string) => (key === "ticket" ? ticket : undefined),
      },
      env: { DB: usageDatabase.db },
      get: () => "request-1",
      executionCtx: { waitUntil: (promise: Promise<unknown>) => waits.push(promise) },
    } as unknown as Context<AppEnv<{ requestId: string }>>;
  });
  afterEach(() => {
    usageDatabase.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function connect() {
    const app = createRoutes();
    // Run the final handler directly for this socket lifecycle fixture; route
    // metadata middleware precedes it in Hono's handler inventory.
    await app.routes
      .filter((route) => route.path === "/position-stream")
      .at(-1)!
      .handler(context, async () => {});
    await Promise.all(waits);
    await vi.advanceTimersByTimeAsync(0);
  }

  function frames() {
    return server.send.mock.calls.map(([message]) => JSON.parse(message));
  }

  it("uses bounded jitter rather than fixed one-second retries", () => {
    expect([0, 1, 2, 3, 4, 5, 20].map((attempt) => positionReconnectDelay(attempt, 1))).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000,
    ]);
    expect(positionReconnectDelay(20, 0)).toBe(15000);
  });

  it("admits confirmed movement, then stops collection on an already open socket at opt-out", async () => {
    const primary = createTestDatabase();
    const heatmapDb = createTestHeatmapDatabase();
    try {
      insertAuthenticatedUser(primary.sqlite, { uid: claims.uid });
      await saveBinding(
        primary.db,
        claims.uid,
        claims.provider,
        {
          roleId: claims.roleId,
          serverId: claims.serverId,
          nickname: "",
          serverName: "",
        },
        { cred: "synthetic", token: "synthetic" },
      );
      primary.sqlite
        .prepare("UPDATE endfield_bindings SET binding_version = ?")
        .run(claims.bindingVersion);
      context.env = {
        ...createMockBindings({ DB: primary.db, heatmapDb: heatmapDb.db }).bindings,
        HEATMAP_INGEST_ENABLED: "1",
        HEATMAP_RECEIPT_SECRET: "test-heatmap-receipt-secret",
      };
      await connect();
      const push = async (x: number, milliseconds: number, generation = 0) => {
        vi.setSystemTime(milliseconds);
        callbacks[generation].onMessage?.({
          type: 1012,
          data: {
            mapId: "base01",
            levelId: "base01_lv001",
            isOnline: true,
            pos: { x, y: 2.41, z: -7 },
          },
        });
        await Promise.all(waits.splice(0));
      };
      await push(-50, 1_000);
      await push(-50, 3_000);
      await push(-47.9, 5_000);
      const cells = () => heatmapDb.sqlite.prepare("SELECT cx, n FROM hm_cell ORDER BY cx").all();
      expect(cells()).toEqual([{ cx: -25, n: 1 }]);
      await push(-47.9, 11_000);
      expect(cells()).toEqual([
        { cx: -25, n: 1 },
        { cx: -24, n: 1 },
      ]);
      await updateHeatmapPreference(context.env, claims.uid, { revision: 0, enabled: false });
      await push(-27, 21_001);
      expect(frames().at(-1)).toMatchObject({ type: "position", data: { pos: { x: -27 } } });
      expect(cells()).toEqual([
        { cx: -25, n: 1 },
        { cx: -24, n: 1 },
      ]);
      expect(server.close).not.toHaveBeenCalled();
      await updateHeatmapPreference(context.env, claims.uid, { revision: 1, enabled: true });
      primary.sqlite
        .prepare("UPDATE endfield_bindings SET binding_version = binding_version + 1")
        .run();
      await push(-9, 31_002);
      expect(cells()).toEqual([
        { cx: -25, n: 1 },
        { cx: -24, n: 1 },
      ]);
      expect(heatmapDb.sqlite.prepare("SELECT COUNT(*) AS n FROM hm_seen").get()).toEqual({ n: 2 });
      server.dispatchEvent(new Event("close"));
      expect(
        primary.sqlite.prepare("SELECT service,outcome,count FROM service_usage_daily").all(),
      ).toEqual([{ service: "position_stream", outcome: "first_position", count: 1 }]);
    } finally {
      heatmapDb.close();
      primary.close();
    }
  });

  it("backs off rapid reconnects and cancels pending reconnect on client close", async () => {
    await connect();
    callbacks[0]!.onClose?.(remoteClose);
    callbacks[0]!.onError?.(socketError);
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    callbacks[1]!.onSubscribed?.();
    callbacks[1]!.onClose?.(remoteClose);
    await vi.advanceTimersByTimeAsync(1999);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.connect).toHaveBeenCalledTimes(3);
    callbacks[2]!.onClose?.(remoteClose);
    server.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(60000);
    expect(mocks.connect).toHaveBeenCalledTimes(3);
  });

  it("resets backoff only after a stable subscribed connection", async () => {
    await connect();
    callbacks[0]!.onClose?.(remoteClose);
    await vi.advanceTimersByTimeAsync(1000);
    callbacks[1]!.onSubscribed?.();
    await vi.advanceTimersByTimeAsync(60000);
    callbacks[1]!.onClose?.(remoteClose);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.connect).toHaveBeenCalledTimes(3);
  });

  it("records fixed upstream termination metadata without changing reconnect behavior", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await connect();
    callbacks[0]!.onClose?.(remoteClose);
    expect(warn).toHaveBeenCalledWith(
      "[locator][position-stream] reconnect scheduled",
      expect.objectContaining({
        reason: "upstream-closed",
        upstreamTermination: "remote-close",
        upstreamPhase: "subscribed",
        upstreamCode: 1006,
        upstreamConnectionLifetimeMs: 12_345,
      }),
    );
  });

  it("ignores a failed in-flight upstream connection after the client has closed", async () => {
    let rejectConnection!: (reason: Error) => void;
    mocks.connect.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectConnection = reject;
        }),
    );
    await connect();
    server.dispatchEvent(new Event("close"));
    const sent = server.send.mock.calls.length;
    rejectConnection(new Error("Network connection lost."));
    await vi.advanceTimersByTimeAsync(60000);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(server.send).toHaveBeenCalledTimes(sent);
  });

  it("aborts a pending upgrade and closes a late upstream connection", async () => {
    let finish!: (value: TestSocket) => void;
    mocks.connect.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await connect();
    const signal = mocks.connect.mock.calls[0]![0].signal as AbortSignal;
    server.dispatchEvent(new Event("close"));
    expect(signal.aborted).toBe(true);
    const upstream = new TestSocket();
    finish(upstream);
    await vi.advanceTimersByTimeAsync(0);
    expect(upstream.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans client listeners immediately when the initial send fails", async () => {
    const remove = vi.spyOn(server, "removeEventListener");
    server.send.mockImplementation(() => {
      throw new Error("peer gone");
    });
    await connect();
    expect(server.close).toHaveBeenCalledWith(1011, "send failed");
    expect(remove.mock.calls.map(([type]) => type).sort()).toEqual(["close", "error", "message"]);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes an unauthorized stream with a policy code", async () => {
    ticket = undefined;
    mocks.binding.mockRejectedValueOnce(new ApiError(401, "UNAUTHORIZED", "invalid binding"));
    await connect();
    expect(server.close).toHaveBeenCalledWith(1008, "locator stream unavailable");
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a present empty ticket before upgrading even when a session is available", async () => {
    ticket = "";
    mocks.verifyTicket.mockResolvedValueOnce(null);
    await expect(connect()).rejects.toMatchObject({
      status: 401,
      code: "LOCATOR_SOCKET_TICKET_INVALID",
    });
    expect(mocks.verifyTicket).toHaveBeenCalledWith(context.env, "");
    expect(mocks.identity).not.toHaveBeenCalled();
    expect(server.accept).not.toHaveBeenCalled();
  });

  it.each<Partial<LocatorSocketTicketClaims>>([
    { uid: "other-user" },
    { provider: "skport" },
    { serverId: 2 },
    { roleId: "other-role" },
    { bindingVersion: 6 },
  ])("closes when a verified ticket disagrees with the active binding (%j)", async (change) => {
    mocks.verifyTicket.mockResolvedValueOnce({ ...claims, ...change });
    await connect();
    expect(frames().at(-1)).toMatchObject({
      type: "error",
      error: { status: 409, code: "ENDFIELD_BINDING_MISMATCH" },
    });
    expect(server.close).toHaveBeenCalledExactlyOnceWith(1008, "binding changed");
    expect(mocks.identity).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("rechecks a cookie stream's pinned version when reconnecting and stops on a switch", async () => {
    ticket = undefined;
    await connect();
    expect(mocks.binding).toHaveBeenCalledExactlyOnceWith({ uid: claims.uid }, context.env, {
      bypassCache: true,
    });

    mocks.binding.mockRejectedValueOnce(bindingMismatch());
    callbacks[0]!.onClose?.(remoteClose);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.binding).toHaveBeenLastCalledWith(
      {
        uid: claims.uid,
        expectedSelection: { provider: "skland", serverId: 1, roleId: "role-1", bindingVersion: 7 },
      },
      context.env,
      { bypassCache: true },
    );
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(frames().at(-1)).toMatchObject({
      type: "error",
      error: { status: 409, code: "ENDFIELD_BINDING_MISMATCH" },
    });
    expect(server.close).toHaveBeenCalledExactlyOnceWith(1008, "binding changed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("terminates on a selection change during credential recovery without counting a disconnect", async () => {
    await connect();
    mocks.recover.mockRejectedValueOnce(bindingMismatch());
    callbacks[0]!.onMessage?.({ type: 1012, data: { code: 10000, data: position } });
    callbacks[0]!.onClose?.(remoteClose);
    await Promise.all(waits);
    expect(mocks.recover).toHaveBeenCalledOnce();
    expect(frames().map(({ type }) => type)).toEqual(["status", "status", "error"]);
    expect(frames().at(-1)).toMatchObject({
      error: { status: 409, code: "ENDFIELD_BINDING_MISMATCH" },
    });
    expect(server.close).toHaveBeenCalledExactlyOnceWith(1008, "binding changed");
    expect(telemetry).toEqual([
      expect.objectContaining({
        event: "locator.position_stream",
        firstPositionMs: null,
        upstreamDisconnectCount: 0,
        closeReason: "binding-changed",
      }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles parsed errors before positions and emits one private first-position and close record", async () => {
    mocks.connect.mockImplementationOnce(async (_args, handlers) => {
      callbacks.push(handlers);
      vi.setSystemTime(12);
      handlers.onTokenFetched?.(12);
      vi.setSystemTime(27);
      handlers.onUpgradeCompleted?.(15);
      return new TestSocket();
    });
    await connect();
    const first = callbacks[0]!;
    vi.setSystemTime(36);
    first.onAuthenticated?.();
    first.onSubscribed?.();
    first.onMessage?.(null);
    first.onMessage?.({
      type: 1012,
      data: { code: 10002, message: "private provider details", data: position },
    });
    expect(frames().at(-1)).toMatchObject({
      type: "error",
      error: { code: "ENDFIELD_CREDENTIAL_REJECTED" },
    });
    expect(telemetry).toEqual([]);

    vi.setSystemTime(51);
    first.onMessage?.({ type: 1012, data: position });
    expect(frames().at(-1)).toEqual({ type: "position", data: position });
    first.onError?.(socketError);
    first.onClose?.(remoteClose);
    first.onMessage?.({ type: 1012, data: { ...position, levelId: "superseded" } });
    await vi.advanceTimersByTimeAsync(1000);
    const next = callbacks[1]!;
    expect(mocks.connect.mock.calls[1]?.[0].signingKeys).toBe(
      mocks.connect.mock.calls[0]?.[0].signingKeys,
    );
    next.onAuthenticated?.();
    next.onMessage?.({ type: 1012, data: position });
    expect(frames().filter(({ type }) => type === "position")).toHaveLength(2);
    server.dispatchEvent(new Event("close"));
    server.dispatchEvent(new Event("close"));
    next.onClose?.(remoteClose);
    expect(telemetry).toEqual([
      {
        event: "locator.position_stream_first_position",
        schemaVersion: 1,
        provider: "skland",
        colo: "SJC",
        firstPositionMs: 51,
      },
      {
        event: "locator.position_stream",
        schemaVersion: 1,
        provider: "skland",
        colo: "SJC",
        wsTokenMs: 12,
        wsUpgradeMs: 15,
        authAckMs: 9,
        firstPositionMs: 51,
        upstreamDisconnectCount: 1,
        closeReason: "client-closed",
      },
    ]);
  });

  it("records the first authentication failure duration before a later successful attempt", async () => {
    await connect();
    vi.setSystemTime(8000);
    callbacks[0]!.onError?.({
      ...socketError,
      kind: "authentication-timeout",
      phase: "authenticating",
      lifetimeMs: 8000,
    });
    await vi.advanceTimersByTimeAsync(1000);
    callbacks[1]!.onAuthenticated?.();
    server.dispatchEvent(new Event("close"));
    expect(telemetry).toEqual([
      expect.objectContaining({
        event: "locator.position_stream",
        authAckMs: 8000,
        firstPositionMs: null,
        upstreamDisconnectCount: 1,
      }),
    ]);
  });
});

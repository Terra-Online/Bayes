import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  connectEndfieldPositionSocket,
  ENDFIELD_POSITION_HTTP_TIMEOUT_MS,
  ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS,
  ENDFIELD_POSITION_SOCKET_UPGRADE_TIMEOUT_MS,
  getEndfieldPositionHttpFallback,
  getEndfieldPositionFromSocket,
  getEndfieldPosition,
} from "./positionSocket";

vi.mock("./signature", () => ({
  getSignature: async () => "signature",
  createSigningKeyScope: () => ({}),
  createMessageId: () => "message",
  getEndfieldTimestamp: () => "123",
}));
vi.mock("./hosts", () => ({
  getEndfieldHosts: () => ({ baseUrl: "https://upstream.test", wsBaseUrl: "https://socket.test" }),
  buildDeviceHeaders: () => ({}),
  buildUrl: (base: string, path: string) => base + path,
  buildWebSocketHttpUrl: (base: string, path: string) => base + path,
}));

class Socket extends EventTarget {
  accept = vi.fn();
  send = vi.fn();
  // Deliberately does not dispatch close: cleanup must not await a peer event.
  close = vi.fn();
  message(payload: unknown) {
    this.frame(JSON.stringify(payload));
  }
  frame(data: string | ArrayBuffer) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}
const args = {
  provider: "skland" as const,
  roleId: "role",
  serverId: 1,
  cred: "cred",
  token: "token",
};
const position = { pos: { x: 1, y: 2, z: 3 }, levelId: "level", isOnline: true, mapId: "map" };

function socketTokenResponse(): Response {
  return Response.json({ code: 0, data: { token: "socket-token" } });
}

function stalled(): Promise<never> {
  return new Promise(() => {});
}

describe("managed upstream position socket lifecycle", () => {
  let socket: Socket;
  let fetch: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    socket = new Socket();
    fetch = vi
      .fn()
      .mockImplementation(async (url: string) =>
        url.includes("/token") ? socketTokenResponse() : { status: 101, webSocket: socket },
      );
    vi.stubGlobal("fetch", fetch);
  });
  afterEach(() => {
    const remainingTimers = vi.getTimerCount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    expect(remainingTimers).toBe(0);
  });

  it("retains subscription/heartbeat intervals and immediately releases timers/listeners on local close", async () => {
    const removed = vi.spyOn(socket, "removeEventListener");
    const handlers = { onSubscribed: vi.fn(), onError: vi.fn() };
    const connection = await connectEndfieldPositionSocket(args, handlers);
    socket.message({ type: 2 });
    expect(handlers.onSubscribed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(
      socket.send.mock.calls
        .map(([payload]) => JSON.parse(payload).type)
        .filter((type) => type === 3),
    ).toHaveLength(2);
    connection.close(1000, "client closed");
    const sends = socket.send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.send).toHaveBeenCalledTimes(sends);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(removed.mock.calls.map(([type]) => type).sort()).toEqual(["close", "error", "message"]);
  });

  it("passes malformed frames as null and delivers acknowledgements after subscribing", async () => {
    const events: unknown[] = [];
    const connection = await connectEndfieldPositionSocket(args, {
      onSubscribed: () => events.push("subscribed"),
      onMessage: (frame) => events.push(frame),
    });
    socket.frame("{");
    socket.message({ type: "2", msgId: "ack" });
    expect(events).toEqual([null, "subscribed", { type: 2, msgId: "ack" }]);
    connection.close();
  });

  it.each(["close", "error"])("cleans a remote %s once and ignores stale frames", async (type) => {
    const handlers = { onClose: vi.fn(), onError: vi.fn(), onMessage: vi.fn() };
    await connectEndfieldPositionSocket(args, handlers);
    socket.message({ type: 2 });
    const event = new Event(type);
    if (type === "close") {
      Object.defineProperty(event, "code", { value: 1006 });
    }
    socket.dispatchEvent(event);
    socket.dispatchEvent(new Event(type));
    socket.message({ type: 1012, data: position });
    expect(type === "close" ? handlers.onClose : handlers.onError).toHaveBeenCalledOnce();
    expect(type === "close" ? handlers.onClose : handlers.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: type === "close" ? "remote-close" : "socket-error",
        phase: "subscribed",
        code: type === "close" ? 1006 : 1011,
        lifetimeMs: expect.any(Number),
      }),
    );
    expect(handlers.onMessage).toHaveBeenCalledTimes(1); // Authentication acknowledgement only.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes and reports a heartbeat send failure even without a later close event", async () => {
    const onError = vi.fn();
    await connectEndfieldPositionSocket(args, { onError });
    socket.message({ type: 2 });
    socket.send.mockImplementation((payload: string) => {
      if (JSON.parse(payload).type === 3) {
        throw new Error("connection lost");
      }
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "send-failed", phase: "subscribed" }),
    );
    expect(socket.close).toHaveBeenCalledWith(1011, "upstream error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the existing authentication deadline and tears it down after firing", async () => {
    const onError = vi.fn();
    await connectEndfieldPositionSocket(args, { onError });
    await vi.advanceTimersByTimeAsync(8000);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "authentication-timeout", phase: "authenticating" }),
    );
    expect(socket.close).toHaveBeenCalledWith(1011, "authentication timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not restart intervals when a subscription callback cancels the connection", async () => {
    const controller = new AbortController();
    await connectEndfieldPositionSocket(
      { ...args, signal: controller.signal },
      { onSubscribed: () => controller.abort() },
    );
    socket.message({ type: 2 });
    expect(vi.getTimerCount()).toBe(0);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("cancels a pending handshake and closes a socket that arrives after cancellation", async () => {
    let finish!: (response: unknown) => void;
    fetch.mockImplementation(async (url: string) =>
      url.includes("/token")
        ? socketTokenResponse()
        : new Promise((resolve) => {
            finish = resolve;
          }),
    );
    const controller = new AbortController();
    const pending = getEndfieldPositionFromSocket({ ...args, signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow("client canceled");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    controller.abort(new Error("client canceled"));
    await rejected;
    finish({ status: 101, webSocket: socket });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.accept).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledWith(1000, "request canceled");
    expect(socket.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("parses a one-shot frame once and prefers an available position over a frame error", async () => {
    const pending = getEndfieldPositionFromSocket(args);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(0);
    socket.message({ type: 2 });
    const wire = JSON.stringify({ type: 1012, data: { code: 10001, data: position } });
    const parse = vi.spyOn(JSON, "parse");
    socket.frame(wire);
    expect(parse.mock.calls.filter(([raw]) => raw === wire)).toHaveLength(1);
    await expect(pending).resolves.toEqual(position);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { stage: "authentication", authenticated: false, positionDeadline: 12_000, wait: 8_000 },
    { stage: "first position", authenticated: true, positionDeadline: 100, wait: 100 },
  ])("reports a 504 from the $stage deadline and closes the socket", async (scenario) => {
    const pending = getEndfieldPositionFromSocket(args, scenario.positionDeadline);
    const rejected = expect(pending).rejects.toMatchObject({
      status: 504,
      code: "ENDFIELD_POSITION_SOCKET_TIMEOUT",
      details: { authAckSeen: scenario.authenticated, subscriptionSent: scenario.authenticated },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.accept).toHaveBeenCalledOnce();
    if (scenario.authenticated) {
      socket.message({ type: 2 });
    }
    await vi.advanceTimersByTimeAsync(scenario.wait);
    await rejected;
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("reports both bridge durations and keeps the connection after the upgrade deadline", async () => {
    const controller = new AbortController();
    const handlers = { onTokenFetched: vi.fn(), onUpgradeCompleted: vi.fn() };
    fetch
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve(socketTokenResponse()), 20)),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ status: 101, webSocket: socket }), 30),
          ),
      );
    const pending = connectEndfieldPositionSocket({ ...args, signal: controller.signal }, handlers);
    await vi.advanceTimersByTimeAsync(50);
    await pending;

    expect(handlers.onTokenFetched.mock.calls).toEqual([[20]]);
    expect(handlers.onUpgradeCompleted.mock.calls).toEqual([[30]]);
    expect(vi.getTimerCount()).toBe(1); // Socket authentication deadline.
    await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_SOCKET_UPGRADE_TIMEOUT_MS);
    expect(fetch.mock.calls[1]?.[1].signal.aborted).toBe(false);
    expect(socket.close).not.toHaveBeenCalled();
    controller.abort();
    expect(socket.close).toHaveBeenCalledWith(1000, "request canceled");
  });

  it("times the one-shot token, upgrade, auth ack and first valid position without changing the result", async () => {
    const timing = {
      onSocketToken: vi.fn(),
      onSocketUpgrade: vi.fn(),
      onSocketAuthAck: vi.fn(() => {
        throw new Error("observer unavailable");
      }),
      onSocketFirstPosition: vi.fn(),
    };
    fetch
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve(socketTokenResponse()), 20)),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ status: 101, webSocket: socket }), 30),
          ),
      );
    const pending = getEndfieldPositionFromSocket({ ...args, timing });
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(11);
    socket.message({ type: 2 });
    await vi.advanceTimersByTimeAsync(17);
    socket.message({ type: 1012, data: { code: 0, data: position } });

    await expect(pending).resolves.toEqual(position);
    expect(timing.onSocketToken.mock.calls).toEqual([[20]]);
    expect(timing.onSocketUpgrade.mock.calls).toEqual([[30]]);
    expect(timing.onSocketAuthAck.mock.calls).toEqual([[11]]);
    expect(timing.onSocketFirstPosition.mock.calls).toEqual([[28]]);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a stalled token response body and skips the upgrade", async () => {
    const json = vi.fn(stalled);
    fetch.mockResolvedValueOnce({ ok: true, status: 200, json });
    const handlers = { onTokenFetched: vi.fn(), onUpgradeCompleted: vi.fn() };
    const rejected = expect(connectEndfieldPositionSocket(args, handlers)).rejects.toMatchObject({
      status: 504,
      code: "ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS - 1);
    expect(json).toHaveBeenCalledOnce();
    expect(handlers.onTokenFetched).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(handlers.onTokenFetched.mock.calls).toEqual([
      [ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS],
    ]);
    expect(handlers.onUpgradeCompleted).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("settles an upgrade deadline before accepting and closing a late socket exactly once", async () => {
    let finishUpgrade!: (response: unknown) => void;
    fetch.mockResolvedValueOnce(socketTokenResponse()).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpgrade = resolve;
        }),
    );
    const handlers = { onTokenFetched: vi.fn(), onUpgradeCompleted: vi.fn() };
    const rejected = expect(connectEndfieldPositionSocket(args, handlers)).rejects.toMatchObject({
      status: 504,
      code: "ENDFIELD_POSITION_SOCKET_UPGRADE_TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_SOCKET_UPGRADE_TIMEOUT_MS);
    await rejected;
    expect(handlers.onTokenFetched.mock.calls).toEqual([[0]]);
    expect(handlers.onUpgradeCompleted.mock.calls).toEqual([
      [ENDFIELD_POSITION_SOCKET_UPGRADE_TIMEOUT_MS],
    ]);
    expect(vi.getTimerCount()).toBe(0);

    finishUpgrade({ status: 101, webSocket: socket });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.accept).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.close.mock.calls[0]?.[0]).toBe(1000);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("bounds the error body of a non-101 upgrade response", async () => {
    const body = vi.fn(stalled);
    fetch.mockResolvedValueOnce(socketTokenResponse()).mockResolvedValueOnce({
      status: 403,
      text: body,
    });
    const rejected = expect(connectEndfieldPositionSocket(args, {})).rejects.toMatchObject({
      status: 504,
      code: "ENDFIELD_POSITION_SOCKET_UPGRADE_TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_SOCKET_UPGRADE_TIMEOUT_MS);
    await rejected;
    expect(body).toHaveBeenCalledOnce();
  });

  it("classifies an HTTP response-body abort as a deadline instead of invalid JSON", async () => {
    const json = vi.fn<(signal: AbortSignal) => Promise<never>>(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    fetch.mockImplementationOnce(async (_url: string, init: RequestInit) => ({
      status: 200,
      ok: true,
      json: () => json(init.signal!),
    }));
    const rejected = expect(getEndfieldPositionHttpFallback(args)).rejects.toMatchObject({
      status: 504,
      code: "ENDFIELD_POSITION_HTTP_TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_HTTP_TIMEOUT_MS);
    await rejected;
    expect(json).toHaveBeenCalledOnce();
  });

  it("uses one timed socket fallback after a stalled HTTP fetch", async () => {
    fetch.mockImplementationOnce(stalled);
    const timing = { onHttpAttempt: vi.fn(), onSocketAttempt: vi.fn() };
    const pending = getEndfieldPosition({ ...args, timing });
    await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_HTTP_TIMEOUT_MS);
    expect(timing.onHttpAttempt.mock.calls).toEqual([[ENDFIELD_POSITION_HTTP_TIMEOUT_MS]]);
    expect(timing.onSocketAttempt).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(25);
    socket.message({ type: 2 });
    socket.message({ type: 1012, data: position });
    await expect(pending).resolves.toEqual(position);
    expect(timing.onSocketAttempt.mock.calls).toEqual([[25]]);
  });

  it("includes both failure codes and reports 504 if socket recovery times out", async () => {
    fetch.mockRejectedValueOnce(new Error("connection lost")).mockImplementationOnce(stalled);
    const onSocketAttempt = vi.fn();
    const pending = getEndfieldPosition({ ...args, timing: { onSocketAttempt } });
    const rejected = expect(pending).rejects.toMatchObject({
      status: 504,
      code: "ENDFIELD_POSITION_UPSTREAM_UNAVAILABLE",
      details: { httpCode: "FETCH_FAILED", socketCode: "ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT" },
    });
    await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS);
    await rejected;
    expect(onSocketAttempt.mock.calls).toEqual([[ENDFIELD_POSITION_SOCKET_TOKEN_TIMEOUT_MS]]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { upstreamCode: "10002", status: 401, code: "ENDFIELD_CREDENTIAL_REJECTED" },
    { upstreamCode: "10001", status: 502, code: "ENDFIELD_DEVICE_REJECTED" },
  ])("preserves $code from socket fallback", async ({ upstreamCode, status, code }) => {
    fetch.mockRejectedValueOnce(new Error("connection lost"));
    const rejected = expect(getEndfieldPosition(args)).rejects.toMatchObject({
      status,
      code,
      details: { upstreamCode: Number(upstreamCode), seenTypes: [2, 1012] },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    socket.message({ type: 2 });
    socket.message({ type: 1012, data: { code: upstreamCode } });
    await rejected;
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("does not fetch or fall back when the caller is already canceled", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("canceled", "AbortError"));
    await expect(getEndfieldPosition({ ...args, signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("propagates caller abort without starting fallback even as the HTTP deadline fires", async () => {
    const controller = new AbortController();
    const reason = new Error("caller canceled");
    fetch.mockImplementationOnce((_url: string, init: RequestInit) => {
      init.signal!.addEventListener("abort", () => controller.abort(reason), { once: true });
      return stalled();
    });
    const rejected = expect(
      getEndfieldPosition({ ...args, signal: controller.signal }),
    ).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(ENDFIELD_POSITION_HTTP_TIMEOUT_MS);
    await rejected;
    expect(fetch).toHaveBeenCalledOnce();
  });
});

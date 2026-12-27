import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NotificationRecord } from "@/repositories/notifications";
import type { Bindings } from "@/types/app";

const mocks = vi.hoisted(() => ({ unread: vi.fn(), notification: vi.fn(), fanout: vi.fn() }));
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: DurableObjectState,
      protected env: Bindings,
    ) {}
  },
}));
vi.mock("@/repositories/notifications", () => ({
  getNotificationUnreadCounts: mocks.unread,
  getLiveNotification: mocks.notification,
  serializeNotificationItem: (notification: unknown) => notification,
}));
import { OEMNotificationDO, publishNotificationsCreated } from "./live";

class TestSocket {
  attachment: unknown;
  send = vi.fn();
  close = vi.fn();
  serializeAttachment(value: unknown) {
    this.attachment = value;
  }
  deserializeAttachment() {
    return this.attachment;
  }
}

describe("notification Durable Object lifecycle", () => {
  let object: OEMNotificationDO;
  let sockets: TestSocket[];
  let accept: ReturnType<typeof vi.fn>;
  let env: Bindings;
  let autoResponse: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    sockets = [];
    accept = vi.fn((socket: TestSocket) => sockets.push(socket));
    autoResponse = vi.fn();
    env = {
      DB: {},
      OEM_NOTIFICATION_DO: {
        idFromName: (uid: string) => uid,
        get: () => ({ fetch: mocks.fanout }),
      },
    } as unknown as Bindings;
    vi.stubGlobal(
      "WebSocketRequestResponsePair",
      class {
        constructor(
          readonly request: string,
          readonly response: string,
        ) {}
      },
    );
    object = new OEMNotificationDO(
      {
        id: { name: "user-1" },
        getWebSockets: () => sockets,
        acceptWebSocket: accept,
        setWebSocketAutoResponse: autoResponse,
      } as unknown as DurableObjectState,
      env,
    );
    mocks.unread.mockResolvedValue({ system: 1, community: 0, total: 1 });
    vi.stubGlobal(
      "WebSocketPair",
      class {
        0 = new TestSocket();
        1 = new TestSocket();
      },
    );
    const NativeResponse = globalThis.Response;
    vi.stubGlobal(
      "Response",
      class extends NativeResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          super(body, init?.status === 101 ? { status: 200 } : init);
          if (init?.status === 101) {
            Object.defineProperty(this, "status", { value: 101 });
            Object.defineProperty(this, "webSocket", { value: init.webSocket });
          }
        }
      },
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const request = () =>
    new Request("https://notify.internal/connect", {
      headers: {
        upgrade: "websocket",
        "x-oem-notify-user": "user-1",
        "x-oem-notify-client-id": "client-1",
      },
    });

  it("registers the fixed heartbeat for platform echo and preserves nonce clients", async () => {
    expect(autoResponse).toHaveBeenCalledWith(
      expect.objectContaining({ request: "OEMping1", response: "OEMping1" }),
    );
    const socket = new TestSocket();
    await object.webSocketMessage(socket as unknown as WebSocket, "Ab234567");
    expect(socket.send).toHaveBeenCalledWith("Ab234567");
  });

  it.each([2, 10, 100])(
    "sends read changes to at most the newest ten of %i connections",
    async (count) => {
      for (let i = 0; i < count; i++) {
        const socket = new TestSocket();
        socket.serializeAttachment({
          uid: "user-1",
          clientId: `tab-${i}`,
          connectedAt: new Date(i * 1000).toISOString(),
        });
        sockets.push(socket);
      }
      const response = await object.fetch(
        new Request("https://notify.internal/read", {
          method: "POST",
          headers: { "x-oem-notify-user": "user-1" },
          body: JSON.stringify({
            category: "system",
            ids: ["notice"],
            readAt: "2026-11-11T00:00:00.000Z",
          }),
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ delivered: Math.min(count, 10) });
      for (let i = 0; i < count; i++) {
        expect(sockets[i]!.send).toHaveBeenCalledTimes(i >= count - 10 ? 1 : 0);
        expect(sockets[i]!.close).not.toHaveBeenCalled();
      }
      expect(mocks.unread).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sockets[count - 1]!.send.mock.calls[0]![0])).toMatchObject({
        event: "notification.read",
        category: "system",
        ids: ["notice"],
        unread: { total: 1 },
      });
    },
  );

  it("hydrates delayed upserts so they cannot undo a committed read", async () => {
    await object.fetch(request());
    const socket = sockets[0]!;
    socket.send.mockClear();
    const readAt = "2026-11-11T00:00:00.000Z";
    mocks.notification.mockResolvedValue({
      notification: { id: "notice", recipientUserId: "user-1", readAt },
      unread: { system: 0, community: 0, total: 0 },
    });
    await object.fetch(
      new Request("https://notify.internal/fanout", {
        method: "POST",
        headers: { "x-oem-notify-user": "user-1" },
        body: JSON.stringify({
          event: "notification.upserted",
          notification: { id: "notice", readAt: null },
          unread: { total: 1 },
        }),
      }),
    );
    expect(JSON.parse(socket.send.mock.calls[0]![0])).toMatchObject({
      notification: { readAt },
      unread: { total: 0 },
    });
  });

  it("continues read delivery past a disconnected socket and avoids counts with no subscribers", async () => {
    const read = () =>
      object.fetch(
        new Request("https://notify.internal/read", {
          method: "POST",
          headers: { "x-oem-notify-user": "user-1" },
          body: JSON.stringify({
            category: "system",
            ids: null,
            readAt: "2026-11-11T00:00:00.000Z",
          }),
        }),
      );
    expect(await (await read()).json()).toMatchObject({ delivered: 0 });
    expect(mocks.unread).not.toHaveBeenCalled();
    for (const id of ["first", "second"]) {
      const socket = new TestSocket();
      socket.serializeAttachment({
        uid: "user-1",
        clientId: id,
        connectedAt: "2026-11-01T00:00:00Z",
      });
      sockets.push(socket);
    }
    sockets[0]!.send.mockImplementation(() => {
      throw new Error("disconnected");
    });
    expect(await (await read()).json()).toMatchObject({ delivered: 1 });
    expect(sockets[1]!.send).toHaveBeenCalledOnce();
  });

  it("rejects another recipient's read broadcast", async () => {
    await expect(
      object.fetch(
        new Request("https://notify.internal/read", {
          method: "POST",
          headers: { "x-oem-notify-user": "other" },
          body: "{}",
        }),
      ),
    ).rejects.toThrow("mismatch");
    expect(mocks.unread).not.toHaveBeenCalled();
  });

  it("does not accept an orphan socket when the ready snapshot cannot be read", async () => {
    mocks.unread.mockRejectedValue(new Error("D1_ERROR: D1 DB is overloaded."));
    await expect(object.fetch(request())).rejects.toThrow("overloaded");
    expect(accept).not.toHaveBeenCalled();
  });

  it("replaces only the same client and sends the ready snapshot", async () => {
    const previous = new TestSocket();
    previous.serializeAttachment({ clientId: "client-1" });
    const anotherTab = new TestSocket();
    anotherTab.serializeAttachment({ clientId: "client-2" });
    sockets.push(previous, anotherTab);
    expect((await object.fetch(request())).status).toBe(101);
    expect(previous.close).toHaveBeenCalledWith(1000, "connection replaced");
    expect(anotherTab.close).not.toHaveBeenCalled();
    expect(sockets[2]!.send).toHaveBeenCalledWith(
      JSON.stringify({
        event: "notification.ready",
        unread: { system: 1, community: 0, total: 1 },
      }),
    );
  });

  it("completes the close handshake and catches heartbeat send failures", async () => {
    const socket = new TestSocket();
    await object.webSocketClose(socket as unknown as WebSocket, 1000, "done", true);
    expect(socket.close).toHaveBeenCalledWith(1000, "peer closed");
    expect(console.warn).not.toHaveBeenCalled();
    socket.send.mockImplementation(() => {
      throw new Error("Network connection lost.");
    });
    await expect(
      object.webSocketMessage(socket as unknown as WebSocket, "aB123456"),
    ).resolves.toBeUndefined();
    expect(socket.close).toHaveBeenCalledWith(1011, "websocket error");
    expect(console.error).toHaveBeenCalled();
    socket.close.mockImplementation(() => {
      throw new Error("already closed");
    });
    await expect(
      object.webSocketMessage(socket as unknown as WebSocket, "close"),
    ).resolves.toBeUndefined();
  });

  it("closes an accepted socket if sending its ready snapshot fails", async () => {
    accept.mockImplementation((socket: TestSocket) => {
      sockets.push(socket);
      socket.send.mockImplementation(() => {
        throw new Error("Network connection lost.");
      });
    });
    await expect(object.fetch(request())).rejects.toThrow("Network connection lost.");
    expect(sockets[0]!.close).toHaveBeenCalledWith(1011, "ready snapshot failed");
  });

  it("keeps committed notifications recoverable when live fanout fails", async () => {
    const notifications = ["first", "second"].map(
      (id) => ({ id, recipientUserId: "user-1" }) as NotificationRecord,
    );
    mocks.notification.mockImplementation(async (_database: unknown, id: string) => ({
      notification: notifications.find((item) => item.id === id),
      unread: { system: 1, community: 0, total: 1 },
    }));
    mocks.fanout
      .mockRejectedValueOnce(new Error("Durable Object reset because its code was updated."))
      .mockResolvedValueOnce(Response.json({ delivered: 1 }));
    await expect(publishNotificationsCreated(env, notifications)).resolves.toBeUndefined();
    expect(mocks.fanout).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("remains persisted"),
      expect.objectContaining({ notificationId: "first" }),
    );
  });
});

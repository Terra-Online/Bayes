import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { agreePolicy, getEndfieldMapMarkList } from "./mapClient";

const account = {
  provider: "skport" as const,
  roleId: "international-role",
  serverId: 2,
  cred: "international-credential",
  token: "signing-token",
};
let gameFetch: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(() => {
  gameFetch = vi.fn<typeof fetch>(() => {
    throw new Error("Unconfigured game request");
  });
  vi.stubGlobal("fetch", gameFetch);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reads the selected international role's map from Skport with its game origin", async () => {
  const marks = { code: 0, data: [{ id: "international-mark", isUserMarked: true }] };
  gameFetch.mockImplementationOnce(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe("https://zonai.skport.com");
    expect(url.pathname).toBe("/web/v1/game/endfield/map/mark/list");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      mapId: "map02",
      roleId: "international-role",
      serverId: "2",
    });
    expect(request.headers.get("origin")).toBe("https://game.skport.com");
    expect(request.headers.get("cred")).toBe("international-credential");
    return Response.json(marks);
  });
  expect(await getEndfieldMapMarkList({ ...account, mapId: "map02" })).toEqual(marks);
});

it("authorizes map policy for the selected Skport role without sending the signing token", async () => {
  gameFetch.mockImplementationOnce(async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe("https://zonai.skport.com/web/v1/game/endfield/map/agree-policy");
    expect(request.method).toBe("POST");
    expect(request.headers.get("origin")).toBe("https://game.skport.com");
    expect(request.headers.get("cred")).toBe("international-credential");
    request.headers.forEach((value) => expect(value).not.toContain(account.token));
    expect(await request.json()).toEqual({ roleId: "international-role", serverId: "2" });
    return Response.json({ code: 0, data: {} });
  });
  await expect(agreePolicy(account)).resolves.toBeUndefined();
});

it("rejects immediately and skips fetch when agreePolicy is aborted during signing", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const controller = new AbortController();
  let signStarted!: () => void;
  const entered = new Promise<void>((resolve) => {
    signStarted = resolve;
  });
  let released = false;
  let releaseSign!: () => void;
  const holdSign = new Promise<void>((resolve) => {
    releaseSign = () => {
      released = true;
      resolve();
    };
  });
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args) => {
    signStarted();
    await holdSign;
    return sign(...args);
  });

  const reason = new DOMException("canceled during sign", "AbortError");
  const pending = agreePolicy({ ...account, signal: controller.signal });
  try {
    await entered;
    controller.abort(reason);
    const settled = await Promise.race([
      pending.then(
        () => {
          throw new Error("agreePolicy unexpectedly resolved");
        },
        (error: unknown) => ({ error, released }),
      ),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("agreePolicy waited for held signing")), 1000),
      ),
    ]);
    expect(settled.released).toBe(false);
    expect(settled.error).toBe(reason);
    releaseSign();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gameFetch).not.toHaveBeenCalled();
  } finally {
    releaseSign();
    await Promise.allSettled([pending]);
    process.off("unhandledRejection", onUnhandled);
  }
  expect(unhandled).toEqual([]);
});

it("preserves signal.reason when agreePolicy is aborted while reading the response body", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const controller = new AbortController();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let released = false;
  let releaseStream!: () => void;
  const holdStream = new Promise<void>((resolve) => {
    releaseStream = () => {
      released = true;
      try {
        streamController?.close();
      } catch {
        // Ignore if already closed.
      }
      resolve();
    };
  });
  let bodyReadEntered!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    bodyReadEntered = resolve;
  });
  let jsonStarted!: () => void;
  const jsonStartedPromise = new Promise<void>((resolve) => {
    jsonStarted = resolve;
  });
  let capturedResponse: Response | undefined;
  gameFetch.mockImplementationOnce(async () => {
    const stream = new ReadableStream<Uint8Array>(
      {
        start(c) {
          streamController = c;
        },
        pull() {
          bodyReadEntered();
          return holdStream;
        },
      },
      { highWaterMark: 0 },
    );
    const response = new Response(stream, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const originalJson = response.json.bind(response);
    response.json = (() => {
      const result = originalJson();
      if (response.bodyUsed) {
        jsonStarted();
      }
      return result;
    }) as typeof response.json;
    capturedResponse = response;
    return response;
  });

  const reason = new DOMException("canceled during body read", "AbortError");
  const pending = agreePolicy({ ...account, signal: controller.signal });
  try {
    await Promise.all([jsonStartedPromise, readEntered]);
    expect(capturedResponse?.bodyUsed).toBe(true);
    controller.abort(reason);
    const settled = await Promise.race([
      pending.then(
        () => {
          throw new Error("agreePolicy unexpectedly resolved");
        },
        (error: unknown) => ({ error, released }),
      ),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("agreePolicy waited for held response body")), 1000),
      ),
    ]);
    expect(settled.released).toBe(false);
    expect(settled.error).toBe(reason);
  } finally {
    releaseStream();
    await Promise.allSettled([pending]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off("unhandledRejection", onUnhandled);
  }
  expect(unhandled).toEqual([]);
});

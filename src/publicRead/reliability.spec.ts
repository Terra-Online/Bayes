import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PublicCommentNode } from "@/repositories/submission/types";
import { publicReadResponse } from "@/routes/uploads/responses";
import { createMockBindings } from "@/test/bindings";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertCommentSnapshot } from "@/test/fixtures/commentSnapshots";
import { insertImageSnapshot } from "@/test/fixtures/imageSnapshots";
import { insertSubmission } from "@/test/fixtures/submissions";
import { insertUser } from "@/test/fixtures/users";
import type { Bindings } from "@/types/app";

import {
  readPublicCommentsFromWorkersCache,
  readPublicImagesFromWorkersCache,
} from "./client/client";
import { PublicReadCache } from "./origin/entrypoint";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("cloudflare:workers", () => ({
  exports: { PublicReadCache: { fetch: mocks.fetch } },
  WorkerEntrypoint: class {
    constructor(
      protected ctx: ExecutionContext,
      protected env: Bindings,
    ) {}
  },
}));
const fetchPublicImagesFromWorkersCache = async (
  payload: Parameters<typeof readPublicImagesFromWorkersCache>[0],
) => publicReadResponse(await readPublicImagesFromWorkersCache(payload));
const fetchPublicCommentsFromWorkersCache = async (
  payload: Parameters<typeof readPublicCommentsFromWorkersCache>[0],
) => publicReadResponse(await readPublicCommentsFromWorkersCache(payload));

let database: TestDatabase;
let backgroundTasks: Promise<unknown>[];
let context: ExecutionContext;
beforeEach(() => {
  mocks.fetch.mockReset();
  database = createTestDatabase();
  backgroundTasks = [];
  context = {
    waitUntil: (promise: Promise<unknown>) => backgroundTasks.push(promise),
  } as unknown as ExecutionContext;
});
afterEach(async () => {
  await Promise.all(backgroundTasks);
  vi.restoreAllMocks();
  database.close();
});

describe("bounded public reads", () => {
  it("caches only the preview winner separately and invalidates it with the full gallery", async () => {
    const origin = new PublicReadCache(context, createMockBindings({ DB: database.db }).bindings);
    insertUser(database.sqlite, { uid: "author" });
    for (let i = 0; i < 11; i++) {
      insertImageSnapshot(database.sqlite, {
        id: "i" + i,
        markerId: "m",
        userId: "author",
        createdAt: `2026-11-${i + 10} 00:00:00`,
      });
    }
    const base =
      "https://public-read-cache.internal/images?markerId=m&namespace=prod&assetBaseUrl=https://assets.example";
    const preview = await origin.fetch(new Request(base + "&limit=10&preview=1"));
    const gallery = await origin.fetch(new Request(base + "&limit=24"));
    expect(preview.headers.get("cache-tag")).toMatch(/^ugc-image:/);
    expect(preview.headers.get("cache-tag")).toBe(gallery.headers.get("cache-tag"));
    expect(await preview.json()).toEqual({
      items: [{ id: "i1", markerId: "m", url: "https://assets.example/images/i1.webp" }],
    });
    expect(((await gallery.json()) as { items: unknown[] }).items).toHaveLength(11);
  });
  it("retains exact numeric cache tags across calls without sharing marker content", async () => {
    const origin = new PublicReadCache(context, createMockBindings({ DB: database.db }).bindings);
    const read = (id: string) =>
      origin.fetch(
        new Request(
          `https://public-read-cache.internal/comments?markerId=${id}&limit=6&replyLimit=3&namespace=prod`,
        ),
      );
    const first = await read("0123");
    expect(await first.json()).toEqual({ items: [] });
    insertUser(database.sqlite, { uid: "author" });
    insertCommentSnapshot(database.sqlite, { id: "published", markerId: "0123", userId: "author" });
    const second = await read("0123");
    const distinct = await read("123");
    expect(await second.json()).toMatchObject({ items: [{ id: "published" }] });
    expect(await distinct.json()).toEqual({ items: [] });
    expect(second.headers.get("cache-tag")).toEqual(first.headers.get("cache-tag"));
    expect(second.headers.get("cache-tag")).not.toEqual(distinct.headers.get("cache-tag"));
  });

  it.each(["images"])("trims unused %s entries before other marker bodies finish", async (kind) => {
    let finishSlow!: () => void;
    const firstItems = [
      { id: "returned", markerId: "first", replies: [] },
      { id: "unused", markerId: "first", replies: [] },
    ];
    // Final output alone cannot show when excess entries were discarded.
    // Observe selection while the slow body is still pending to protect memory use.
    const trimItems = vi.spyOn(firstItems, "slice");
    mocks.fetch.mockImplementation(async (request: Request) => ({
      ok: true,
      json: () =>
        new URL(request.url).searchParams.get("markerId") === "first"
          ? Promise.resolve({ items: firstItems })
          : new Promise((resolve) => {
              finishSlow = () => resolve({ items: [] });
            }),
    }));
    const payload = {
      markerIds: ["first", "slow"],
      limit: 1,
      replyLimit: 1,
      cacheNamespace: "prod" as const,
      assetBaseUrl: "https://assets.example",
    };
    const responsePromise =
      kind === "images"
        ? fetchPublicImagesFromWorkersCache(payload)
        : fetchPublicCommentsFromWorkersCache(payload);
    try {
      await vi.waitFor(() => expect(finishSlow).toBeTypeOf("function"));
      expect(trimItems).toHaveBeenCalledWith(0, 1);
    } finally {
      finishSlow();
      await responsePromise;
    }
    expect(await (await responsePromise).json()).toEqual({ items: [firstItems[0]] });
  });

  it("records bounded failure diagnostics including response-body failures", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.fetch.mockImplementation(async (request: Request) => {
      if (new URL(request.url).searchParams.get("markerId") === "success") {
        return Response.json({ items: [] });
      }
      return {
        ok: true,
        status: 200,
        json: async () => {
          throw new Error("Network connection lost.");
        },
      };
    });
    const response = await fetchPublicImagesFromWorkersCache({
      markerIds: ["success", "failed-1", "failed-2", "failed-3", "failed-4"],
      limit: 6,
      cacheNamespace: "prod",
      assetBaseUrl: "https://assets.example",
    });
    expect(response.headers.get("x-oem-failed-marker-count")).toBe("4");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      "[public-read] partial marker response",
      expect.objectContaining({
        kind: "image",
        failedMarkerCount: 4,
        totalMarkerCount: 5,
        failures: Array.from({ length: 3 }, () =>
          expect.objectContaining({
            stage: "body",
            upstreamStatus: 200,
            message: "Network connection lost.",
          }),
        ),
      }),
    );
  });

  it("uses canonical comment trees on misses and hits while preserving branch limits and partial results", async () => {
    const userId = "author";
    insertUser(database.sqlite, { uid: userId });
    insertCommentSnapshot(database.sqlite, { id: "older-root", userId });
    insertCommentSnapshot(database.sqlite, {
      id: "public-root",
      userId,
      createdAt: "2026-09-11T00:00:00.000Z",
    });
    insertCommentSnapshot(database.sqlite, {
      id: "hidden-root",
      userId,
      createdAt: "2026-09-12T00:00:00.000Z",
      reviewStatus: "pending_audit",
    });
    insertCommentSnapshot(database.sqlite, {
      id: "hidden-connector",
      userId,
      parentId: "hidden-root",
      depth: 1,
      reviewStatus: "pending_audit",
    });
    for (const id of ["grandchild-1", "grandchild-2"]) {
      insertCommentSnapshot(database.sqlite, {
        id,
        userId,
        parentId: "hidden-connector",
        depth: 2,
      });
    }
    for (let index = 0; index < 10; index++) {
      insertCommentSnapshot(database.sqlite, {
        id: `reply-${index}`,
        userId,
        parentId: "hidden-root",
        depth: 1,
      });
    }

    const origin = new PublicReadCache(context, createMockBindings({ DB: database.db }).bindings);
    const cache = new Map<number, { items: PublicCommentNode[] }>();
    mocks.fetch.mockImplementation(async (request: Request) => {
      const params = new URL(request.url).searchParams;
      if (params.get("markerId") === "broken") {
        return new Response(null, { status: 503 });
      }
      const replyLimit = Number(params.get("replyLimit"));
      let decoded = cache.get(replyLimit);
      if (!decoded) {
        const response = await origin.fetch(request);
        if (!response.ok) {
          return response;
        }
        decoded = await response.json<{ items: PublicCommentNode[] }>();
        cache.set(replyLimit, decoded);
      }
      // Keep the decoded body observable to catch a second traversal of canonical trees.
      return { ok: true, status: 200, json: async () => decoded };
    });
    const payload = { markerIds: ["marker-1"], limit: 1, cacheNamespace: "prod" as const };
    const read = async (replyLimit: number) => {
      const result = await readPublicCommentsFromWorkersCache({ ...payload, replyLimit });
      if (!result.ok) {
        throw new Error(result.error.message);
      }
      return result.payload.items;
    };

    const rootsOnly = await read(0);
    expect(rootsOnly).toMatchObject([{ type: "comment", id: "public-root", replies: [] }]);
    expect(rootsOnly[0]).toBe(cache.get(0)?.items[0]);

    const tree = await read(10);
    expect(tree).toHaveLength(1);
    expect(tree[0]).toMatchObject({ type: "placeholder", id: "hidden-root", replyCount: 11 });
    expect(tree[0]?.replies).toHaveLength(10);
    expect(tree[0]?.replies[0]).toMatchObject({
      type: "placeholder",
      id: "hidden-connector",
      replies: [{ id: "grandchild-1" }, { id: "grandchild-2" }],
    });
    expect(tree[0]).toBe(cache.get(10)?.items[0]);
    const queriesAfterMisses = database.queries.length;

    const oneReply = await read(1);
    expect(oneReply).toMatchObject([
      {
        id: "hidden-root",
        replies: [{ id: "hidden-connector", replies: [{ id: "grandchild-1" }] }],
      },
    ]);
    const nine = await read(9);
    expect(nine[0]?.replies).toHaveLength(9);
    expect(nine[0]).not.toBe(tree[0]);
    expect(nine[0]?.replies[0]).toBe(tree[0]?.replies[0]);
    expect(tree[0]?.replies).toHaveLength(10);
    expect((await read(0))[0]).toBe(rootsOnly[0]);
    expect((await read(10))[0]).toBe(tree[0]);
    expect([...cache.keys()]).toEqual([0, 10]);
    expect(database.queries).toHaveLength(queriesAfterMisses);

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const partial = publicReadResponse(
      await readPublicCommentsFromWorkersCache({
        ...payload,
        markerIds: ["marker-1", "broken"],
        replyLimit: 10,
      }),
      true,
    );
    expect(partial.status).toBe(200);
    expect(partial.headers.get("cache-control")).toBe("private, no-store");
    expect(await partial.json()).toEqual({
      items: tree,
      partial: true,
      failedMarkerIds: ["broken"],
    });
  });

  it("keeps malformed reply trees out of successful public responses", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.fetch.mockResolvedValueOnce(Response.json({ items: [{ id: "broken", replies: {} }] }));
    const response = await fetchPublicCommentsFromWorkersCache({
      markerIds: ["broken"],
      limit: 20,
      replyLimit: 3,
      cacheNamespace: "prod",
    });
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("limits fanout until response bodies are consumed and preserves marker order", async () => {
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    let drainBodies = false;
    mocks.fetch.mockImplementation(async (request: Request) => {
      active += 1;
      peak = Math.max(peak, active);
      const markerId = new URL(request.url).searchParams.get("markerId");
      return {
        ok: true,
        json: () =>
          new Promise((resolve) => {
            const release = () => {
              active -= 1;
              resolve({ items: [{ id: markerId, markerId }] });
            };
            if (drainBodies) {
              release();
            } else {
              releases.push(release);
            }
          }),
      };
    });
    const markerIds = Array.from(
      { length: 20 },
      (_, index) => `marker-${String(index).padStart(2, "0")}`,
    );
    const responsePromise = fetchPublicImagesFromWorkersCache({
      markerIds,
      limit: 6,
      cacheNamespace: "prod",
      assetBaseUrl: "https://assets.example",
    });
    try {
      await vi.waitFor(() => expect(releases).toHaveLength(8));
      expect(mocks.fetch).toHaveBeenCalledTimes(8);
      releases
        .splice(0)
        .reverse()
        .forEach((release) => release());
      await vi.waitFor(() => expect(releases).toHaveLength(8));
      releases.splice(0).forEach((release) => release());
      await vi.waitFor(() => expect(releases).toHaveLength(4));
      releases.splice(0).forEach((release) => release());
      const response = await responsePromise;
      expect(peak).toBe(8);
      expect(await response.json()).toEqual({
        items: markerIds.map((markerId) => ({ id: markerId, markerId })),
      });
    } finally {
      // Release existing bodies and immediately consume any later bodies. The
      // bounded wait also clears its polling timer if the client never settles.
      drainBodies = true;
      releases.splice(0).forEach((release) => release());
      let settled = false;
      void responsePromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1000 });
      await responsePromise;
    }
  });

  it.each(["images", "comments"])(
    "does not cache D1 failures in the %s entrypoint",
    async (kind) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      insertUser(database.sqlite, { uid: "author" });
      insertSubmission(database.sqlite, {
        id: "stored",
        userId: "author",
        kind: kind === "images" ? "image" : "comment",
      });

      const before = database.sqlite.prepare("SELECT * FROM ugc_submissions").all();
      database.hooks.beforeQuery = (sql) => {
        if (/ugc_(submissions|public_submissions)/.test(sql)) {
          throw new Error("D1_ERROR: D1 DB is overloaded.");
        }
      };
      const bindings = createMockBindings({ DB: database.db });
      const cache = new PublicReadCache(context, bindings.bindings);
      const request = new Request(
        `https://public-read-cache.internal/${kind}?markerId=marker-1&limit=6&replyLimit=3&namespace=prod&assetBaseUrl=https://assets.example`,
      );
      const response = await cache.fetch(request);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toMatchObject({ code: "DEPENDENCY_OVERLOADED" });
      expect(database.sqlite.prepare("SELECT * FROM ugc_submissions").all()).toEqual(before);

      database.hooks.beforeQuery = undefined;
      const recovered = await cache.fetch(request);
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({ items: [{ id: "stored" }] });
      expect(database.sqlite.prepare("SELECT * FROM ugc_submissions").all()).toEqual(before);
    },
  );

  it("redacts unexpected origin failures without retry hints and recovers stored comments", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    insertUser(database.sqlite, { uid: "author" });
    insertSubmission(database.sqlite, { id: "stored", userId: "author" });

    const before = database.sqlite.prepare("SELECT * FROM ugc_submissions").all();
    database.hooks.beforeQuery = () => {
      throw new Error("D1_ERROR: private database detail");
    };
    const bindings = createMockBindings({ DB: database.db });
    const cache = new PublicReadCache(context, bindings.bindings);
    const request = new Request(
      "https://public-read-cache.internal/comments?markerId=marker-1&limit=6&replyLimit=0&namespace=prod",
    );
    const failed = await cache.fetch(request);
    expect(failed.status).toBe(500);
    expect(failed.headers.get("cache-control")).toBe("private, no-store");
    expect(failed.headers.get("retry-after")).toBeNull();
    expect(await failed.json()).toEqual({
      code: "INTERNAL_ERROR",
      message: "Internal server error.",
    });
    expect(database.sqlite.prepare("SELECT * FROM ugc_submissions").all()).toEqual(before);

    database.hooks.beforeQuery = undefined;
    const recovered = await cache.fetch(request);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ items: [{ id: "stored" }] });
    expect(database.sqlite.prepare("SELECT * FROM ugc_submissions").all()).toEqual(before);
  });
});

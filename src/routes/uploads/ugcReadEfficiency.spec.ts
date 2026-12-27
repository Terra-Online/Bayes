import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "@/app";
import { PublicReadCache } from "@/publicRead/origin/entrypoint";
import type {
  PublicSubmissionComment,
  PublicSubmissionImage,
} from "@/repositories/submission/types";
import { runWithAuthRequest } from "@/services/auth/betterAuth";
import { createMockBindings, type MockBindings } from "@/test/bindings";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertAuthenticatedUser, type SessionHeaders } from "@/test/fixtures/auth";
import {
  insertCommentSnapshot,
  type CommentSnapshotFixture,
} from "@/test/fixtures/commentSnapshots";
import { insertImageSnapshot, type ImageSnapshotFixture } from "@/test/fixtures/imageSnapshots";
import { insertUser } from "@/test/fixtures/users";
import type { Bindings } from "@/types/app";

const workersCache = vi.hoisted(() => ({
  fetch: vi.fn<(request: Request, init?: RequestInit) => Promise<Response>>(),
}));
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  exports: { PublicReadCache: workersCache },
  WorkerEntrypoint: class {
    constructor(
      protected ctx: ExecutionContext,
      protected env: Bindings,
    ) {}
  },
}));
vi.mock("@cloudflare/containers", () => ({ getRandom: vi.fn() }));

let database: TestDatabase;
let bindings: MockBindings;
let app: ReturnType<typeof createApp>;
let viewerHeaders: SessionHeaders;
let lifetimes: Promise<unknown>[][];

beforeEach(() => {
  workersCache.fetch.mockReset();
  database = createTestDatabase();

  viewerHeaders = insertAuthenticatedUser(database.sqlite, { uid: "viewer" }).headers;
  insertUser(database.sqlite, { uid: "other" });
  bindings = createMockBindings({ DB: database.db });
  bindings.bindings.UGC_ASSET_BASE_URL = "https://assets.example";
  bindings.bindings.UGC_UPLOAD_TEST_PREFIX = "";
  app = createApp();
  lifetimes = [];
  // Simulate the external Workers transport while executing the actual origin and SQL.
  workersCache.fetch.mockImplementation((request: Request) => {
    const pending: Promise<unknown>[] = [];
    lifetimes.push(pending);
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    } as unknown as ExecutionContext;
    return new PublicReadCache(ctx, bindings.bindings).fetch(request);
  });
});
afterEach(async () => {
  await Promise.all(lifetimes.flat());
  vi.restoreAllMocks();
  database.close();
});

async function request(path: string, headers?: HeadersInit, domain: "uploads" | "ugc" = "uploads") {
  const pending: Promise<unknown>[] = [];
  lifetimes.push(pending);
  return runWithAuthRequest(() =>
    app.request(`https://api.example.com/${domain}/v1${path}`, { headers }, bindings.bindings, {
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    } as unknown as ExecutionContext),
  );
}
function insertReadSubmission(
  input: (CommentSnapshotFixture | ImageSnapshotFixture) & { kind?: "image" | "comment" },
): void {
  if (input.kind === "image") {
    insertImageSnapshot(database.sqlite, { ...input, kind: "image" });
  } else {
    insertCommentSnapshot(database.sqlite, { ...input, content: input.content ?? undefined });
  }
}
function submissionQueries() {
  return database.queries.filter(({ sql }) => /ugc_(submissions|public_submissions)/.test(sql));
}
function reactionQueries() {
  return submissionQueries().filter(
    ({ sql }) => /AS viewer_(upvoted|vote)/.test(sql) && !/WITH/.test(sql),
  );
}

describe("UGC query migration", () => {
  it("keeps the six legacy reads equivalent, including mine precedence, access and caching", async () => {
    insertReadSubmission({ id: "photo", userId: "other", kind: "image" });
    insertReadSubmission({ id: "reply", userId: "other" });
    insertReadSubmission({ id: "draft", userId: "viewer", reviewStatus: "pending_audit" });
    for (const path of [
      "/images?markerId=marker-1&view=detail&includeMine=1",
      "/images?markerId=marker-1&publicOnly=1",
      "/images/mine?markerId=marker-1",
      "/images/photo?markerId=marker-1",
      "/comments?markerId=marker-1",
      "/comments?markerId=marker-1&publicOnly=1",
      "/comments/mine?markerId=marker-1",
      "/comments/reply?markerId=marker-1",
    ]) {
      const legacy = await request(path, viewerHeaders);
      const current = await request(path, viewerHeaders, "ugc");
      expect(current.status, path).toBe(200);
      expect(current.status).toBe(legacy.status);
      expect(current.headers.get("cache-control")).toBe(legacy.headers.get("cache-control"));
      expect(await current.json()).toEqual(await legacy.json());
    }
    for (const domain of ["uploads", "ugc"] as const) {
      for (const kind of ["comments", "images"]) {
        expect((await request(`/${kind}/mine?markerId=marker-1`, undefined, domain)).status).toBe(
          401,
        );
        expect((await request(`/${kind}`, undefined, domain)).status).toBe(422);
      }
    }
  });

  it.each(["uploads", "ugc"] as const)(
    "keeps %s detail sections private and reads both pages in one D1 call",
    async (domain) => {
      insertReadSubmission({ id: "public", userId: "other", kind: "image" });
      insertReadSubmission({
        id: "own",
        userId: "viewer",
        kind: "image",
        reviewStatus: "pending_audit",
      });
      const query = "/images?view=detail&includeMine=1&markerId=";
      const batch = vi.spyOn(database.db, "batch");
      const response = await request(query + "%20marker-1%20", viewerHeaders, domain);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const data = await response.json();
      expect(data).toMatchObject({
        images: { items: [{ id: "public" }], partial: false },
        mine: { items: [{ id: "own" }] },
      });
      expect(batch.mock.calls.filter(([queries]) => queries.length === 2)).toHaveLength(1);
      batch.mockClear().mockRejectedValueOnce(new Error("D1 batch unavailable"));
      const split = await request(query + "marker-1", viewerHeaders, domain);
      expect(split.status).toBe(200);
      expect(await split.json()).toEqual(data);
      expect(batch).toHaveBeenCalledTimes(1);
      batch.mockClear();
      const empty = await request(query + "%20", viewerHeaders, domain);
      expect(await empty.json()).toEqual({
        images: { items: [], partial: false },
        mine: { items: [] },
      });
      expect(batch).not.toHaveBeenCalled();
      expect(workersCache.fetch).not.toHaveBeenCalled();
    },
  );

  it("combines current gallery, own pending images and personalized comments for one marker", async () => {
    const batch = vi.spyOn(database.db, "batch");
    insertReadSubmission({ id: "photo", userId: "other", kind: "image" });
    insertReadSubmission({
      id: "own",
      userId: "viewer",
      kind: "image",
      reviewStatus: "pending_audit",
    });
    insertReadSubmission({ id: "draft", userId: "viewer", reviewStatus: "pending_audit" });
    insertReadSubmission({ id: "hidden", userId: "other", reviewStatus: "pending_audit" });
    const path = "/detail?markerId=marker-1";
    const response = await request(path + "&includeMine=1", viewerHeaders, "ugc");
    expect(response.status).toBe(200);
    // With no published comments the overlay needs only a single statement.
    expect(batch.mock.calls.some(([queries]) => queries.length === 2)).toBe(true);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.json();
    expect(body).toMatchObject({
      images: { items: [{ id: "photo" }] },
      mine: { items: [{ id: "own" }] },
      comments: { items: [{ id: "draft" }] },
    });
    const images = await request(
      "/images?markerId=marker-1&view=detail&includeMine=1",
      viewerHeaders,
    );
    const comments = await request("/comments?markerId=marker-1&replyLimit=10", viewerHeaders);
    expect(body).toEqual({ ...((await images.json()) as object), comments: await comments.json() });
    const anonymous = await request(path, undefined, "ugc");
    expect(await anonymous.json()).toEqual({
      images: { items: [expect.objectContaining({ id: "photo" })] },
      comments: { items: [] },
    });
    expect((await request(path + "&includeMine=1", undefined, "ugc")).status).toBe(401);
    expect((await request(path + "&markerIds=other", undefined, "ugc")).status).toBe(422);
  });

  it.each(["images", "mine"])(
    "isolates a failed %s query inside an aggregate detail read",
    async (failed) => {
      insertReadSubmission({ id: "public", userId: "other", kind: "image" });
      insertReadSubmission({
        id: "own",
        userId: "viewer",
        kind: "image",
        reviewStatus: "pending_audit",
      });
      database.hooks.beforeQuery = (sql) => {
        if (
          sql.includes("ranked_images") &&
          sql.includes("frontier_snapshot_id") === (failed === "mine")
        ) {
          throw new Error("private diagnostics");
        }
      };
      const response = await request(
        "/detail?markerId=marker-1&includeMine=1",
        viewerHeaders,
        "ugc",
      );
      expect(response.status).toBe(207);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const body = (await response.json()) as Record<string, unknown>;
      expect(body[failed]).toMatchObject({ error: { status: 500 } });
      expect(body[failed === "mine" ? "images" : "mine"]).toMatchObject({
        items: [{ id: failed === "mine" ? "public" : "own" }],
      });
      expect(body.comments).toEqual({ items: [] });
      expect(JSON.stringify(body)).not.toContain("private diagnostics");
      for (const domain of ["uploads", "ugc"] as const) {
        const sections = await request(
          "/images?view=detail&markerId=marker-1&includeMine=1",
          viewerHeaders,
          domain,
        );
        expect(sections.status).toBe(207);
        expect(sections.headers.get("x-oem-partial-response")).toBe("true");
        expect(sections.headers.get("cache-control")).toBe("private, no-store");
        expect(await sections.json()).toEqual({ images: body.images, mine: body.mine });
      }
    },
  );

  it("requires an active session for mine and never forwards credentials to the shared comment cache", async () => {
    const path = "/detail?markerId=marker-1";
    const suspended = insertAuthenticatedUser(database.sqlite, { uid: "suspended", role: "s" });
    const invalid = { authorization: "Bearer invalid" };
    expect((await request(path + "&includeMine=1", suspended.headers, "ugc")).status).toBe(403);
    expect((await request(path + "&includeMine=1", invalid, "ugc")).status).toBe(401);
    expect((await request(path + "&markerId=other", undefined, "ugc")).status).toBe(422);
    expect(workersCache.fetch).not.toHaveBeenCalled();
    insertReadSubmission({ id: "draft", userId: "viewer", reviewStatus: "pending_openai" });
    const response = await request(path + "&includeMine=0", viewerHeaders, "ugc");
    expect(await response.json()).toEqual({
      images: { items: [] },
      comments: { items: [expect.objectContaining({ id: "draft" })] },
    });
    const cacheRequest = workersCache.fetch.mock.calls[0]![0];
    expect(cacheRequest.headers.has("authorization")).toBe(false);
    expect(cacheRequest.headers.has("cookie")).toBe(false);
    const anonymous = await request(path, invalid, "ugc");
    expect(anonymous.status).toBe(200);
    expect(anonymous.headers.get("cache-control")).toBe("private, no-store");
    expect(await anonymous.json()).toEqual({ images: { items: [] }, comments: { items: [] } });
  });

  it("keeps successful detail sections on failure, without exposing private diagnostics", async () => {
    workersCache.fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const response = await request("/detail?markerId=m&includeMine=1", viewerHeaders, "ugc");
    expect(response.status).toBe(207);
    expect(response.headers.get("x-oem-partial-response")).toBe("true");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      images: { items: [] },
      mine: { items: [] },
      comments: { error: { status: 503 } },
    });
    database.hooks.beforeQuery = (sql) => {
      if (sql.includes("ranked_images")) {
        throw new Error("private diagnostic");
      }
    };
    const partial = await request("/detail?markerId=m", undefined, "ugc");
    expect(partial.status).toBe(207);
    const body = await partial.json();
    expect(body).toMatchObject({ images: { error: { status: 500 } }, comments: { items: [] } });
    expect(JSON.stringify(body)).not.toContain("private diagnostic");
    workersCache.fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const unavailable = await request("/detail?markerId=m", undefined, "ugc");
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("retry-after")).toBe("5");
  });

  it("includes an older popular image in the latest ten across galleries and previews", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => "photo-" + i);
    ids.forEach((id, i) =>
      insertImageSnapshot(database.sqlite, {
        id,
        userId: "viewer",
        createdAt: `2026-11-${21 - i} 00:00:00`,
      }),
    );
    database.sqlite.exec(`
      INSERT INTO ugc_submission_upvotes (submission_id, user_id, active)
      VALUES ('photo-6', 'other', 1), ('photo-10', 'other', 1)
    `);
    const page = ids.slice(0, 10).map((id) => ({ id }));
    const query = "?markerId=marker-1&scope=prod";
    const gallery = await request("/images" + query + "&view=detail");
    expect(await gallery.json()).toMatchObject({ items: page });
    const combined = await request("/detail" + query + "&includeMine=1", viewerHeaders, "ugc");
    expect(await combined.json()).toMatchObject({ images: { items: page }, mine: { items: page } });
    const preview = await request("/previews?markerIds=marker-1&scope=prod", undefined, "ugc");
    expect(await preview.json()).toMatchObject({ items: [{ imageId: "photo-6" }] });
    const smaller = await request("/images" + query + "&limit=6", undefined, "ugc");
    expect(await smaller.json()).toMatchObject({ items: page.slice(0, 6) });
  });

  it("returns only the winning public preview from the first ten and separates empty and failed markers", async () => {
    workersCache.fetch.mockImplementation(async (req) => {
      const markerId = new URL(req.url).searchParams.get("markerId");
      if (markerId === "failed") {
        return Response.json({}, { status: 503 });
      }
      if (markerId === "empty") {
        return Response.json({ items: [] });
      }
      return Response.json({
        items: [1, 2, 2, 1, 1, 1, 3, 1, 1, 3, 9].map((upvoteCount, i) => ({
          markerId,
          id: "photo-" + i,
          url: "https://assets.example/" + i,
          upvoteCount,
          createdAt: "2026-12-" + (20 - i) + " 00:00:00",
        })),
      });
    });
    const path = "/previews?markerIds=m,empty,m";
    const complete = await request(path, viewerHeaders, "ugc");
    expect(complete.status).toBe(200);
    expect(complete.headers.get("cache-control")).toBe("public, max-age=30");
    const items = [
      { markerId: "m", imageId: "photo-9", url: "https://assets.example/9" },
      { markerId: "empty", imageId: null, url: null },
    ];
    expect(await complete.json()).toEqual({ items });
    expect(database.queries).toEqual([]);
    const partial = await request(path + ",failed", undefined, "ugc");
    expect(partial.headers.get("cache-control")).toBe("private, no-store");
    expect(await partial.json()).toEqual({ items, partial: true, failedMarkerIds: ["failed"] });
    const empty = await request("/previews?markerIds=empty", undefined, "ugc");
    expect(empty.headers.get("cache-control")).toBe("public, max-age=10");
    const failed = await request("/previews?markerIds=failed", undefined, "ugc");
    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("5");
  });

  it("keeps pending and test images out of production previews, including for their owner", async () => {
    insertReadSubmission({ id: "photo", userId: "other", kind: "image" });
    insertReadSubmission({
      id: "pending",
      userId: "viewer",
      kind: "image",
      reviewStatus: "pending_audit",
    });
    insertReadSubmission({
      id: "test",
      userId: "viewer",
      kind: "image",
      filePath: "_test/test.webp",
    });
    const preview = await request("/previews?markerIds=marker-1&scope=prod", viewerHeaders, "ugc");
    expect(await preview.json()).toEqual({
      items: [
        { markerId: "marker-1", imageId: "photo", url: "https://assets.example/images/photo.webp" },
      ],
    });
    for (const param of [
      "",
      "  ",
      "m&markerIds=other",
      "m&includeMine=1",
      Array.from({ length: 101 }, (_, i) => i).join(","),
    ]) {
      expect((await request("/previews?markerIds=" + param, viewerHeaders, "ugc")).status).toBe(
        422,
      );
    }
    expect(workersCache.fetch).toHaveBeenCalledTimes(1);
  });
});

// Returned-ID SQL observation protects the read budget; authentication queries are separate.
describe("personalized UGC cache overlays", () => {
  it("selects current detail images while a deleted image is still cached and retained for its owner", async () => {
    insertReadSubmission({ id: "archived", userId: "viewer", kind: "image" });
    insertReadSubmission({ id: "visible", userId: "other", kind: "image" });
    const list = "/images?markerId=marker-1&scope=prod";
    const cached = await (await request(list + "&publicOnly=1")).json();
    workersCache.fetch.mockImplementation(async () => Response.json(cached));
    database.sqlite.exec(
      "UPDATE ugc_submissions SET deleted_at=CURRENT_TIMESTAMP, deleted_by=user_id WHERE id='archived'",
    );
    expect(await (await request(list + "&publicOnly=1")).json()).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: "archived" })]),
    });
    const detail = await request(list + "&view=detail");
    expect(detail.headers.get("cache-control")).toBe("private, no-store");
    expect(await detail.json()).toMatchObject({ items: [{ id: "visible" }] });
    const owner = await request(list + "&view=detail&includeMine=1", viewerHeaders);
    expect(await owner.json()).toMatchObject({
      images: { items: [{ id: "visible" }] },
      mine: { items: [{ id: "archived", status: "stale" }] },
    });
  });

  it("only requests reactions for images returned by the public cache", async () => {
    insertReadSubmission({ id: "image-1", userId: "other", kind: "image" });
    insertReadSubmission({
      id: "not-returned",
      userId: "other",
      kind: "image",
      createdAt: "2026-09-01",
    });
    database.sqlite.exec(
      "INSERT INTO ugc_submission_upvotes (submission_id, user_id, active) VALUES ('image-1', 'viewer', 1), ('not-returned', 'viewer', 1)",
    );
    const path = "/images?markerIds=marker-1,marker-2&scope=prod&limit=1";
    const response = await request(path, viewerHeaders);
    expect(reactionQueries()).toHaveLength(1);
    expect(reactionQueries()[0]!.values).toEqual([
      "viewer",
      '["marker-1","marker-2"]',
      "image-1",
      "\\_test/%",
    ]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      items: [{ id: "image-1", upvoted: true, flagged: false }],
    });
    const publicOnly = await request(`${path}&publicOnly=1`, viewerHeaders);
    expect(publicOnly.headers.get("cache-control")).toMatch(/^public, max-age=\d+$/);
    const anonymous = await request(path);
    expect(anonymous.headers.get("cache-control")).toBe("private, no-store");
    const publicPayload = (await publicOnly.json()) as { items: PublicSubmissionImage[] };
    expect(publicPayload).toMatchObject({ items: [{ id: "image-1" }] });
    expect(publicPayload.items[0]).not.toHaveProperty("upvoted");
    expect(await anonymous.json()).toEqual(publicPayload);
    expect(reactionQueries()).toHaveLength(1);
  });

  it("includes returned nested replies in reaction lookups while preserving pending roots", async () => {
    for (const [id, parentId, depth] of [
      ["root", null, 0],
      ["reply", "root", 1],
      ["nested", "reply", 2],
    ] as const) {
      insertReadSubmission({ id, parentId, depth, userId: "other" });
    }
    insertReadSubmission({ id: "pending", userId: "viewer", reviewStatus: "pending_audit" });
    insertReadSubmission({
      id: "other-pending",
      userId: "other",
      reviewStatus: "pending_audit",
    });
    insertReadSubmission({
      id: "pending-reply",
      userId: "viewer",
      parentId: "reply",
      depth: 2,
      reviewStatus: "pending_openai",
    });
    database.sqlite
      .exec(`INSERT INTO ugc_submission_votes (submission_id, user_id, value) VALUES ('nested', 'viewer', -1), ('root', 'other', 1);
      INSERT INTO ugc_submission_flags (submission_id, user_id, active) VALUES ('nested', 'viewer', 1), ('root', 'other', 1);`);
    const path = "/comments?markerId=marker-1";
    const response = await request(path, viewerHeaders);
    expect(reactionQueries()).toHaveLength(1);
    expect(reactionQueries()[0]!.values).toEqual([
      "viewer",
      "marker-1",
      '["root","reply","nested"]',
    ]);
    expect(submissionQueries().find(({ sql }) => /LIMIT \?3/.test(sql))!.values).toEqual([
      "viewer",
      "marker-1",
      200,
    ]);
    const payload = (await response.json()) as { items: PublicSubmissionComment[] };
    expect(payload.items.map((item) => item.id)).toEqual(["pending", "root"]);
    const publicRoot = payload.items[1]!;
    const publicReply = publicRoot.replies[0]!;
    expect(publicRoot).toMatchObject({ viewerVote: 0, flagged: false });
    expect(publicReply.replies[0]).toMatchObject({
      id: "nested",
      viewerVote: -1,
      flagged: true,
    });
    expect(publicReply).toMatchObject({
      replyCount: 2,
      replies: [
        expect.objectContaining({ id: "nested" }),
        expect.objectContaining({ id: "pending-reply", status: "pending_openai" }),
      ],
    });
    const anonymous = await request(path);
    expect(anonymous.headers.get("cache-control")).toBe("private, no-store");
    const publicPayload = (await anonymous.json()) as { items: PublicSubmissionComment[] };
    expect(publicPayload.items.map((item) => item.id)).toEqual(["root"]);
    expect(publicPayload.items[0]!.replies[0]).toMatchObject({
      replyCount: 1,
      replies: [expect.objectContaining({ id: "nested" })],
    });
    const publicNested = publicPayload.items[0]!.replies[0]!.replies[0];
    expect(publicNested).not.toHaveProperty("viewerVote");
    expect(publicNested).not.toHaveProperty("flagged");
    const publicOnly = await request(`${path}&publicOnly=1`, viewerHeaders);
    expect(publicOnly.headers.get("cache-control")).toMatch(/^public, max-age=\d+$/);
    expect(await publicOnly.json()).toEqual(publicPayload);
    expect(reactionQueries()).toHaveLength(1);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each(["images", "comments"])(
    "keeps partial metadata for authenticated %s responses",
    async (kind) => {
      workersCache.fetch.mockImplementation(async (request: Request) =>
        new URL(request.url).searchParams.get("markerId") === "marker-1"
          ? Response.json({ items: [] })
          : Response.json({}, { status: 503 }),
      );
      const response = await request(
        `/${kind}?markerIds=marker-1,failed-1,failed-2`,
        viewerHeaders,
      );
      expect(await response.json()).toEqual({
        items: [],
        partial: true,
        failedMarkerIds: ["failed-1", "failed-2"],
      });
      expect(response.headers.get("x-oem-partial-response")).toBe("true");
      expect(response.headers.get("x-oem-failed-marker-count")).toBe("2");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(reactionQueries()).toEqual([]);
      // An empty public result still reads the viewer's pending comments.
      expect(submissionQueries()).toHaveLength(kind === "comments" ? 1 : 0);
    },
  );

  it.each(["images", "comments"])(
    "preserves %s origin errors without a viewer lookup",
    async (kind) => {
      workersCache.fetch.mockImplementation(async () => Response.json({}, { status: 503 }));
      const response = await request(`/${kind}?markerId=marker-1`, viewerHeaders);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(submissionQueries()).toEqual([]);
    },
  );

  it.each(["images", "comments"])(
    "keeps the anonymous %s fallback private when credentials are invalid",
    async (kind) => {
      workersCache.fetch.mockImplementation(async () => Response.json({ items: [] }));
      const response = await request(`/${kind}?markerId=marker-1`, {
        authorization: "Bearer invalid-session",
      });
      expect(await response.json()).toEqual({ items: [] });
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(submissionQueries()).toEqual([]);
    },
  );

  it.each(["images", "comments"])(
    "does not read viewer state for anonymous or public-only %s",
    async (kind) => {
      workersCache.fetch.mockImplementation(async () => Response.json({ items: [] }));
      for (const publicOnly of [false, true]) {
        const response = await request(
          `/${kind}?markerId=marker-1${publicOnly ? "&publicOnly=1" : ""}`,
          publicOnly ? viewerHeaders : undefined,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe(
          publicOnly ? `public, max-age=${kind === "images" ? 10 : 5}` : "private, no-store",
        );
      }
      expect(database.queries).toEqual([]);
    },
  );
});

describe("combined point image reads", () => {
  it("shares the authenticated user, keeps private results outside the public cache", async () => {
    insertReadSubmission({
      id: "public",
      userId: "other",
      kind: "image",
      markerId: "m",
      filePath: "_test/public.webp",
    });
    insertReadSubmission({
      id: "pending",
      userId: "viewer",
      kind: "image",
      markerId: "m",
      reviewStatus: "pending_audit",
      filePath: "_test/pending.webp",
    });
    const response = await request("/images?includeMine=1&markerId=m&scope=test", viewerHeaders);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      images: { items: [{ id: "public" }] },
      mine: { items: [{ id: "pending" }] },
    });
    expect(
      submissionQueries().find(({ sql }) =>
        /WITH ranked_images[\s\S]*frontier_snapshot_id/.test(sql),
      )!.values,
    ).toEqual(["viewer", "m", "\\_test/%", 10]);
    expect(reactionQueries()[0]!.values).toEqual(["viewer", "m", "public", "\\_test/%"]);
    // Private selection and credentials must never enter the shared cache request.
    const cachedRequest = workersCache.fetch.mock.calls[0]![0] as Request;
    expect([...new URL(cachedRequest.url).searchParams.keys()]).toEqual([
      "markerId",
      "limit",
      "namespace",
      "assetBaseUrl",
    ]);
    const headerNames: string[] = [];
    cachedRequest.headers.forEach((_value, name) => headerNames.push(name));
    expect(headerNames).toEqual([]);
  });

  it.each(["images", "mine"])("preserves the other section when %s fails", async (part) => {
    // A generic public-section error is a D1 overlay failure (500). External
    // fetch failures are translated by the real client and would yield section 503.
    workersCache.fetch.mockImplementation(async () =>
      Response.json({ items: part === "images" ? [{ id: "public", markerId: "m" }] : [] }),
    );
    database.hooks.beforeQuery = (sql) => {
      if (
        part === "images"
          ? /AS viewer_upvoted/.test(sql)
          : /WITH ranked_images[\s\S]*frontier_snapshot_id/.test(sql)
      ) {
        throw new Error("private diagnostic");
      }
    };
    const response = await request("/images?includeMine=1&markerId=m", viewerHeaders);
    expect(response.status).toBe(207);
    expect(response.headers.get("x-oem-partial-response")).toBe("true");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body[part]).toMatchObject({ error: { status: 500 } });
    expect(body[part === "images" ? "mine" : "images"]).toEqual({ items: [] });
    expect(JSON.stringify(body)).not.toContain("private diagnostic");
  });

  it("preserves failed marker IDs alongside pending images", async () => {
    workersCache.fetch.mockImplementation(async (request: Request) =>
      new URL(request.url).searchParams.get("markerId") === "m"
        ? Response.json({}, { status: 503 })
        : Response.json({ items: [] }),
    );
    insertReadSubmission({
      id: "pending",
      userId: "viewer",
      kind: "image",
      markerId: "m",
      reviewStatus: "pending_audit",
    });
    const response = await request("/images?includeMine=1&markerIds=m,empty", viewerHeaders);
    expect(response.status).toBe(207);
    expect(await response.json()).toMatchObject({
      images: { failedMarkerIds: ["m"] },
      mine: { items: [{ id: "pending" }] },
    });
  });
});

describe("public list cache failures through HTTP", () => {
  it("returns successful markers as an uncacheable partial response", async () => {
    workersCache.fetch.mockImplementation((request: Request) => {
      const markerId = new URL(request.url).searchParams.get("markerId");
      if (markerId === "failed") {
        return Promise.reject(new Error("Network connection lost."));
      }
      return Promise.resolve(
        Response.json({
          items: [{ id: "image-1", markerId }],
        }),
      );
    });

    const response = await request("/images?markerIds=success,failed");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-oem-partial-response")).toBe("true");
    expect(response.headers.get("x-oem-failed-marker-count")).toBe("1");
    await expect(response.json()).resolves.toEqual({
      items: [{ id: "image-1", markerId: "success" }],
      partial: true,
      failedMarkerIds: ["failed"],
    });
  });

  it("returns an error when every marker read fails", async () => {
    workersCache.fetch.mockRejectedValue(new Error("Network connection lost."));

    const response = await request("/images?markerIds=first,second");

    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toMatchObject({
      code: "PUBLIC_CACHE_READ_FAILED",
    });
  });
  it("keeps partial responses uncacheable and propagates overload backoff without retries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    workersCache.fetch.mockImplementation(async (request: Request) => {
      if (new URL(request.url).searchParams.get("markerId") === "failed") {
        return Response.json({}, { status: 503 });
      }
      return Response.json({ items: [] });
    });
    const partial = await request("/comments?markerIds=empty,failed");
    expect(partial.status).toBe(200);
    expect(partial.headers.get("cache-control")).toBe("private, no-store");
    expect(await partial.json()).toEqual({ items: [], partial: true, failedMarkerIds: ["failed"] });
    const failed = await request("/comments?markerId=failed");
    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("5");
    expect(workersCache.fetch).toHaveBeenCalledTimes(3);
  });

  it("handles platform overload before the cache entrypoint is reached", async () => {
    workersCache.fetch.mockRejectedValue(
      Object.assign(new Error("Too much work queued"), { overloaded: true }),
    );
    const response = await request("/images?markerId=failed");
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(workersCache.fetch).toHaveBeenCalledTimes(1);
  });
});

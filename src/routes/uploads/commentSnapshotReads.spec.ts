import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createApp } from "@/app";
import { PublicReadCache } from "@/publicRead/origin/entrypoint";
import { runWithAuthRequest } from "@/services/auth/betterAuth";
import { createMockBindings, type MockBindings } from "@/test/bindings";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertAuthenticatedUser, type SessionHeaders } from "@/test/fixtures/auth";
import { insertSubmission } from "@/test/fixtures/submissions";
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
  const kv = new Map<string, string>();
  bindings.bindings.OEM_KV = {
    get: vi.fn(async (key: string) => kv.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      kv.set(key, value);
    }),
  } as unknown as KVNamespace;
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

async function request(path: string, headers?: HeadersInit) {
  const pending: Promise<unknown>[] = [];
  lifetimes.push(pending);
  return runWithAuthRequest(() =>
    app.request(`https://api.example.com/uploads/v1${path}`, { headers }, bindings.bindings, {
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    } as unknown as ExecutionContext),
  );
}

it.each([
  { published: null, pending: 1 },
  { published: 1, pending: 0 },
  { published: 0, pending: null },
])(
  "pairs owner attachment metadata with the pending snapshot ($published -> $pending)",
  async ({ published, pending }) => {
    insertSubmission(database.sqlite, { id: "root", userId: "viewer", snapshotId: "A" });
    const insert = database.sqlite.prepare(`INSERT INTO ugc_snapshots
    (id,submission_id,kind,revision,content,review_status,creator_user_id,attachments)
    VALUES (?,'root','comment',?,'Solution',?,'viewer',?)`);
    for (const [id, revision, status, spoiler] of [
      ["B", 2, "approved", published],
      ["C", 3, "pending_audit", pending],
    ] as const) {
      const file = spoiler !== null;
      insert.run(
        id,
        revision,
        status,
        file
          ? JSON.stringify([
              {
                id: "test",
                filePath: "comment/root/test.webp",
                mimeType: "image/webp",
                sizeBytes: 10,
                sourceSizeBytes: 10,
                spoiler: Boolean(spoiler),
              },
            ])
          : null,
      );
      database.sqlite
        .prepare("UPDATE ugc_submissions SET revision=? WHERE id='root'")
        .run(revision);
    }
    for (const [headers, id, spoiler] of [
      [undefined, "B", published],
      [viewerHeaders, "C", pending],
    ] as const) {
      const list = (await (await request("/comments?markerId=marker-1", headers)).json()) as {
        items: { snapshotId: string; attachments?: { spoiler: boolean }[] }[];
      };
      const context = (await (
        await request("/comments/root?markerId=marker-1", headers)
      ).json()) as {
        item: { path: typeof list.items };
      };
      for (const root of [list.items[0], context.item.path[0]]) {
        expect(root.snapshotId).toBe(id);
        expect(root.attachments).toEqual(
          spoiler === null
            ? undefined
            : [{ id: "test", sourceSizeBytes: 10, spoiler: Boolean(spoiler) }],
        );
      }
    }
  },
);

it("keeps public A cached while its author reads pending B with replies and reactions", async () => {
  insertSubmission(database.sqlite, {
    id: "root",
    userId: "viewer",
    content: "Published A",
    snapshotId: "A",
  });
  insertSubmission(database.sqlite, { id: "reply", userId: "other", parentId: "root", depth: 1 });
  database.sqlite.exec(
    "INSERT INTO ugc_submission_votes (submission_id,user_id,value) VALUES ('root','viewer',1)",
  );

  database.sqlite
    .exec(`INSERT INTO ugc_snapshots (id,submission_id,kind,revision,content,review_status,creator_user_id)
    VALUES ('B','root','comment',2,'Private B','pending_audit','viewer');
    UPDATE ugc_submissions SET revision=2 WHERE id='root';`);
  const anonymous = await request("/comments?markerId=marker-1");
  expect(anonymous.status).toBe(200);
  expect(await anonymous.json()).toMatchObject({
    items: [{ id: "root", snapshotId: "A", content: "Published A", status: "active" }],
  });
  await Promise.all(lifetimes.flat());
  const owner = await request("/comments?markerId=marker-1", viewerHeaders);
  expect(owner.status).toBe(200);
  expect(owner.headers.get("cache-control")).toBe("private, no-store");
  expect(await owner.json()).toMatchObject({
    items: [
      {
        id: "root",
        snapshotId: "B",
        content: "Private B",
        status: "pending_audit",
        score: 1,
        viewerVote: 1,
        replies: [{ id: "reply" }],
      },
    ],
  });
  const publicUrl = "/comments?markerId=marker-1&publicOnly=1";
  const publicWithSession = await request(publicUrl, viewerHeaders);
  expect(publicWithSession.status).toBe(200);
  expect(publicWithSession.headers.get("cache-control")).toBe("public, max-age=15");
  expect(publicWithSession.headers.has("x-oem-viewer-overlay")).toBe(false);
  expect(publicWithSession.headers.has("set-cookie")).toBe(false);
  const publicPayload = await publicWithSession.json();
  expect(publicPayload).toMatchObject({
    items: [{ id: "root", snapshotId: "A", content: "Published A", replies: [{ id: "reply" }] }],
  });
  expect(publicPayload).not.toMatchObject({ items: [{ viewerVote: 1 }] });
  expect(await (await request(publicUrl)).json()).toEqual(publicPayload);

  const mine = await request("/comments/mine?markerId=marker-1", viewerHeaders);
  expect(await mine.json()).toMatchObject({ items: [{ snapshotId: "B", content: "Private B" }] });
  const context = await request("/comments/root?markerId=marker-1", viewerHeaders);
  expect(await context.json()).toMatchObject({
    item: { path: [{ snapshotId: "B", content: "Private B" }] },
  });
  const cached = await request("/comments?markerId=marker-1");
  expect(await cached.json()).toMatchObject({
    items: [{ snapshotId: "A", content: "Published A", replies: [{ id: "reply" }] }],
  });
});

it("only caches complete public-only results, with a short empty-result lifetime", async () => {
  insertSubmission(database.sqlite, {
    id: "available",
    userId: "other",
    content: "Available",
  });
  const executeOrigin = workersCache.fetch.getMockImplementation()!;
  workersCache.fetch.mockImplementation((request, init) => {
    if (new URL(request.url).searchParams.get("markerId") === "unavailable") {
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    return executeOrigin(request, init);
  });

  const empty = await request("/comments?markerId=empty&publicOnly=1");
  expect(empty.status).toBe(200);
  expect(empty.headers.get("cache-control")).toBe("public, max-age=5");
  expect(await empty.json()).toEqual({ items: [] });

  const partial = await request("/comments?markerIds=marker-1,unavailable&publicOnly=1");
  expect(partial.status).toBe(200);
  expect(partial.headers.get("cache-control")).toBe("private, no-store");
  expect(await partial.json()).toMatchObject({
    items: [{ id: "available" }],
    partial: true,
    failedMarkerIds: ["unavailable"],
  });
});

it("only exposes public badges on comment authors in lists and linked threads", async () => {
  insertUser(database.sqlite, { uid: "pioneer", role: "p" });
  insertUser(database.sqlite, { uid: "admin", role: "a" });
  insertUser(database.sqlite, { uid: "bot", role: "r" });
  insertSubmission(database.sqlite, { id: "root", userId: "pioneer" });
  insertSubmission(database.sqlite, { id: "reply", userId: "admin", parentId: "root", depth: 1 });
  insertSubmission(database.sqlite, { id: "leaf", userId: "bot", parentId: "reply", depth: 2 });

  const list = await request("/comments?markerId=marker-1");
  const { items } = (await list.json()) as { items: { replies: { replies: unknown[] }[] }[] };
  expect(items).toMatchObject([{ author: { role: "p" }, replies: [{ author: { role: "a" } }] }]);
  expect(items[0].replies[0].replies[0]).not.toHaveProperty("author.role");
  const context = await request("/comments/reply?markerId=marker-1");
  expect(await context.json()).toMatchObject({
    item: { path: [{ author: { role: "p" } }, { author: { role: "a" } }] },
  });
});

it("preserves hidden connectors as placeholders in lists and every context entry point", async () => {
  for (const [id, parentId, depth, status] of [
    ["root", null, 0, "active"],
    ["hidden", "root", 1, "stale"],
    ["leaf", "hidden", 2, "active"],
  ] as const) {
    insertSubmission(database.sqlite, { id, parentId, depth, status, userId: "other" });
  }

  const list = await request("/comments?markerId=marker-1");
  expect(await list.json()).toMatchObject({
    items: [
      {
        id: "root",
        replyCount: 1,
        replies: [
          { type: "placeholder", id: "hidden", replies: [{ type: "comment", id: "leaf" }] },
        ],
      },
    ],
  });
  const hidden = await request("/comments/hidden?markerId=marker-1", viewerHeaders);
  expect(hidden.status).toBe(200);
  expect(await hidden.json()).toMatchObject({
    item: {
      targetId: "hidden",
      path: [{ id: "root" }, { type: "placeholder", id: "hidden" }],
      replies: [{ type: "comment", id: "leaf" }],
    },
  });
  expect((await request("/comments/leaf?markerId=wrong")).status).toBe(404);
  const leaf = await request("/comments/leaf?markerId=marker-1");
  expect(await leaf.json()).toMatchObject({
    item: {
      path: [
        { id: "root" },
        { type: "placeholder", id: "hidden" },
        { id: "leaf", parentId: "hidden" },
      ],
      replies: [],
    },
  });
  const root = await request("/comments/root?markerId=marker-1");
  expect(await root.json()).toMatchObject({
    item: {
      path: [{ id: "root" }],
      replies: [
        { type: "placeholder", id: "hidden" },
        { id: "leaf", parentId: "hidden" },
      ],
      repliesTruncated: false,
    },
  });
});

it("identifies the publicly selected translation body while an author has a newer pending version", async () => {
  insertSubmission(database.sqlite, {
    id: "root",
    userId: "viewer",
    content: "Public A",
    snapshotId: "A",
  });

  database.sqlite
    .exec(`INSERT INTO ugc_snapshots (id,submission_id,kind,revision,content,review_status,creator_user_id)
    VALUES ('B','root','comment',2,'Private B','pending_audit','viewer');
    UPDATE ugc_submissions SET revision=2 WHERE id='root';`);
  bindings.publicRateLimit.limit.mockResolvedValue({ success: true });
  const response = await app.request(
    "https://api.example.com/uploads/v1/comments/translations",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commentIds: ["root"], targetLanguage: "en-US", cachedOnly: true }),
    },
    bindings.bindings,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    items: [{ commentId: "root", snapshotId: "A", error: "TRANSLATION_CACHE_MISS" }],
  });
});

it("preserves per-marker vote ranking, reply order and limits without promoting hidden descendants", async () => {
  for (const markerId of ["marker-1", "marker-2"]) {
    for (const suffix of ["low", "high"]) {
      insertSubmission(database.sqlite, { id: `${markerId}-${suffix}`, markerId, userId: "other" });
    }
    for (const suffix of ["a", "b", "c"]) {
      insertSubmission(database.sqlite, {
        id: `${markerId}-reply-${suffix}`,
        markerId,
        userId: "other",
        parentId: `${markerId}-high`,
        depth: 1,
      });
      insertSubmission(database.sqlite, {
        id: `${markerId}-nested-${suffix}`,
        markerId,
        userId: "other",
        parentId: `${markerId}-reply-a`,
        depth: 2,
      });
    }
    database.sqlite
      .prepare(
        "INSERT INTO ugc_submission_votes (submission_id,user_id,value) VALUES (?,'viewer',1)",
      )
      .run(`${markerId}-high`);
  }

  const response = await request("/comments?markerIds=marker-1,marker-2&limit=1&replyLimit=2");
  const { items } = (await response.json()) as {
    items: Array<{
      id: string;
      replyCount: number;
      replies: Array<{ id: string; replies: Array<{ id: string }> }>;
    }>;
  };
  expect(items.map((item) => item.id)).toEqual(["marker-1-high", "marker-2-high"]);
  // Request limits apply recursively, including to cached descendants.
  expect(items[0]).toMatchObject({
    replyCount: 3,
    replies: [
      {
        id: "marker-1-reply-a",
        replies: [{ id: "marker-1-nested-a" }, { id: "marker-1-nested-b" }],
      },
      { id: "marker-1-reply-b", replies: [] },
    ],
  });
  const noReplies = await request("/comments?markerId=marker-1&limit=1&replyLimit=0");
  expect(await noReplies.json()).toMatchObject({
    items: [{ id: "marker-1-high", replyCount: 3, replies: [] }],
  });
});

it("keeps unavailable owner archives private and does not attach them as pending overlays", async () => {
  for (const id of ["rejected", "deleted", "disabled", "unknown"]) {
    insertSubmission(database.sqlite, { id, userId: "viewer" });
  }

  database.sqlite
    .exec(`UPDATE ugc_snapshots SET review_status='rejected' WHERE submission_id='rejected';
    UPDATE ugc_snapshots SET review_status='unknown' WHERE submission_id='unknown';
    UPDATE ugc_submissions SET deleted_at='gone',deleted_by=user_id WHERE id='deleted';
    UPDATE ugc_submissions SET deleted_at='gone',deleted_by='other' WHERE id='disabled';`);
  const mine = await request("/comments/mine?markerId=marker-1", viewerHeaders);
  const payload = (await mine.json()) as {
    items: Array<{ id: string; snapshotId: string; status: string }>;
  };
  expect(payload.items.map((item) => item.id).sort()).toEqual([
    "deleted",
    "disabled",
    "rejected",
    "unknown",
  ]);
  expect(
    payload.items.every(
      (item) => item.status === "stale" && item.snapshotId === `snapshot-${item.id}`,
    ),
  ).toBe(true);
  const publicList = await request("/comments?markerId=marker-1", viewerHeaders);
  expect(await publicList.json()).toMatchObject({ items: [] });
});

it("prunes before branch quotas and keeps cache selection recursive and version-consistent", async () => {
  for (const [id, status] of [
    ["empty", "stale"],
    ["hidden-root", "stale"],
    ["public-root", "active"],
  ] as const) {
    insertSubmission(database.sqlite, { id, status, userId: "other", content: `Body ${id}` });
  }
  insertUser(database.sqlite, { uid: "second-voter" });
  database.sqlite.exec(`INSERT INTO ugc_submission_votes(submission_id,user_id,value) VALUES
    ('empty','viewer',1),('empty','second-voter',1),('hidden-root','viewer',1)`);
  insertSubmission(database.sqlite, {
    id: "dead-child",
    parentId: "hidden-root",
    depth: 1,
    status: "stale",
    userId: "other",
    createdAt: "2020-01-01",
  });
  insertSubmission(database.sqlite, {
    id: "connector",
    parentId: "hidden-root",
    depth: 1,
    status: "stale",
    userId: "other",
    createdAt: "2020-01-02",
  });
  insertSubmission(database.sqlite, {
    id: "leaf",
    parentId: "connector",
    depth: 2,
    userId: "other",
  });
  for (let index = 0; index < 8; index++) {
    insertSubmission(database.sqlite, {
      id: `sibling-${index}`,
      parentId: "hidden-root",
      depth: 1,
      userId: "other",
      createdAt: `2020-02-0${index + 1}`,
    });
  }
  const read = async (replyLimit: number) => {
    const response = await request(`/comments?markerId=marker-1&limit=1&replyLimit=${replyLimit}`);
    expect(response.status).toBe(200);
    return (await response.json()) as {
      items: import("@/repositories/submission/types").PublicCommentNode[];
    };
  };
  const first = await read(1);
  expect(first.items).toEqual([
    {
      type: "placeholder",
      id: "hidden-root",
      markerId: "marker-1",
      parentId: null,
      depth: 0,
      replyCount: 9,
      replies: [
        {
          type: "placeholder",
          id: "connector",
          markerId: "marker-1",
          parentId: "hidden-root",
          depth: 1,
          replyCount: 1,
          replies: [expect.objectContaining({ type: "comment", id: "leaf" })],
        },
      ],
    },
  ]);
  expect(JSON.stringify(first)).not.toContain("Body hidden-root");
  await Promise.all(lifetimes.flat());
  expect(await read(1)).toEqual(first);
  expect((await read(10)).items[0]?.replies).toHaveLength(9);
  expect((await read(0)).items).toMatchObject([
    { type: "comment", id: "public-root", replies: [] },
  ]);
});

it("selects public roots beyond the tree cache window when replies are disabled", async () => {
  for (let index = 0; index < 51; index++) {
    insertSubmission(database.sqlite, {
      id: `hidden-${index}`,
      userId: "other",
      status: "stale",
      createdAt: "2025-01-01",
    });
    insertSubmission(database.sqlite, {
      id: `child-${index}`,
      userId: "other",
      parentId: `hidden-${index}`,
      depth: 1,
    });
  }
  insertSubmission(database.sqlite, {
    id: "public-root",
    userId: "other",
    createdAt: "2020-01-01",
  });
  for (let read = 0; read < 2; read++) {
    const response = await request("/comments?markerId=marker-1&limit=1&replyLimit=0");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      items: [{ id: "public-root", type: "comment", replies: [] }],
    });
    await Promise.all(lifetimes.flat());
  }
});

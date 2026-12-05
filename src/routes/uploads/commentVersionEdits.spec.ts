import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createApp } from "@/app";
import { runWithAuthRequest } from "@/services/auth/betterAuth";
import { createMockBindings, createMockR2Object, type MockBindings } from "@/test/bindings";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertAuthenticatedUser, type SessionHeaders } from "@/test/fixtures/auth";
import { insertCommentSnapshot } from "@/test/fixtures/commentSnapshots";
import { insertImageSnapshot } from "@/test/fixtures/imageSnapshots";

const { cache, redis } = vi.hoisted(() => ({
  cache: { purgeMarker: vi.fn() },
  redis: { zremrangebyscore: vi.fn(), zcard: vi.fn(), zadd: vi.fn(), expire: vi.fn() },
}));
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  exports: { PublicReadCache: cache },
}));
vi.mock("@cloudflare/containers", () => ({ getRandom: vi.fn() }));
vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor() {
      return redis;
    }
  },
}));

let database: TestDatabase;
let mocks: MockBindings;
let author: SessionHeaders;
let admin: SessionHeaders;
let reviewer: SessionHeaders;

beforeEach(() => {
  vi.resetAllMocks();
  for (const fn of Object.values(redis)) {
    fn.mockResolvedValue(0);
  }
  cache.purgeMarker.mockResolvedValue({ success: true });
  database = createTestDatabase();
  author = insertAuthenticatedUser(database.sqlite, { uid: "author" }).headers;
  admin = insertAuthenticatedUser(database.sqlite, { uid: "admin", role: "a" }).headers;
  reviewer = insertAuthenticatedUser(database.sqlite, { uid: "reviewer", role: "p" }).headers;

  insertCommentSnapshot(database.sqlite, {
    id: "comment",
    userId: "author",
    snapshotId: "A",
    content: "Published A",
  });
  mocks = createMockBindings({ DB: database.db });
  mocks.bindings.LOCK_UPLOAD_ENDPOINTS = "false";
  mocks.authRateLimit.limit.mockResolvedValue({ success: true });
  mocks.autoModerationQueue.send.mockResolvedValue({
    metadata: { metrics: { backlogCount: 1, backlogBytes: 64 } },
  });
});
afterEach(() => database.close());

async function edit(body: object, headers = author) {
  return request("/comments/comment/edit", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function request(path: string, init?: RequestInit) {
  const pending: Promise<unknown>[] = [];
  const response = await runWithAuthRequest(() =>
    createApp().request("http://localhost/uploads/v1" + path, init, mocks.bindings, {
      waitUntil: (task: Promise<unknown>) => pending.push(task),
    } as unknown as ExecutionContext),
  );
  await Promise.all(pending);
  return response;
}

it("publishes one reply screenshot per approved version and restricts spoiler edits to its uploader", async () => {
  const file = new File([new Uint8Array([1])], "solution.webp", { type: "image/webp" });
  const form = new FormData();
  form.set("markerId", "marker-1");
  form.set("poiHash", "hash");
  form.set("poiType", "poi");
  form.set("content", "Solution here");
  form.set("parentId", "comment");
  form.set("spoiler", "true");
  form.set("file", file);
  form.append("file", file);
  expect((await request("/comments", { method: "POST", headers: author, body: form })).status).toBe(
    422,
  );
  expect(mocks.ugcBucket.put).not.toHaveBeenCalled();

  form.set("file", file);
  mocks.ugcBucket.put.mockImplementation(async (key) => createMockR2Object({ key, size: 1 }));
  const response = await request("/comments", { method: "POST", headers: author, body: form });
  expect(response.status).toBe(200);
  const { submission } = (await response.json()) as {
    submission: { id: string; snapshotId: string };
  };
  expect(submission).toMatchObject({
    parentId: "comment",
    attachment: { spoiler: true },
    status: "pending_openai",
  });
  const key = mocks.ugcBucket.put.mock.calls[0][0];
  mocks.ugcBucket.get.mockImplementation(async () =>
    Object.assign(
      new Response("x") as Response & { body: ReadableStream },
      createMockR2Object({ key, size: 1, httpMetadata: { contentType: "image/webp" } }),
    ),
  );
  const asset = (snapshotId: string) => `/comments/${submission.id}/snapshots/${snapshotId}/file`;
  const context = `/comments/${submission.id}?markerId=marker-1`;
  const approve = (snapshotId: string) =>
    database.sqlite
      .prepare("UPDATE ugc_snapshots SET review_status='approved' WHERE id=?")
      .run(snapshotId);

  expect((await request(asset(submission.snapshotId))).status).toBe(404);
  expect((await request(asset(submission.snapshotId), { headers: author })).status).toBe(200);
  approve(submission.snapshotId);
  expect((await request(asset(submission.snapshotId))).headers.get("cache-control")).toBe(
    "private, no-store",
  );
  expect(await (await request(context)).json()).toMatchObject({
    item: { path: [{ id: "comment" }, { id: submission.id, attachment: { spoiler: true } }] },
  });

  const unmark = (headers: SessionHeaders) =>
    request(`/comments/${submission.id}/edit`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        content: "Solution here",
        parentSnapshotId: submission.snapshotId,
        attachment: { spoiler: false },
      }),
    });
  expect((await unmark(admin)).status).toBe(403);
  const edited = await unmark(author);
  expect(edited.status).toBe(200);
  const { submission: next } = (await edited.json()) as { submission: { snapshotId: string } };
  expect(next).toMatchObject({ attachment: { spoiler: false }, status: "pending_openai" });
  expect(next.snapshotId).not.toBe(submission.snapshotId);
  expect((await request(asset(next.snapshotId))).status).toBe(404);
  approve(next.snapshotId);
  expect((await request(asset(submission.snapshotId))).status).toBe(404);
  expect((await request(asset(next.snapshotId))).status).toBe(200);
  expect(await (await request(context)).json()).toMatchObject({
    item: { path: [{ id: "comment" }, { id: submission.id, attachment: { spoiler: false } }] },
  });

  const adminEdit = await request(`/comments/${submission.id}/edit`, {
    method: "POST",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify({ content: "Clarified solution", parentSnapshotId: next.snapshotId }),
  });
  expect(adminEdit.status).toBe(200);
  const { submission: pending } = (await adminEdit.json()) as {
    submission: { snapshotId: string };
  };
  expect(pending).toMatchObject({ attachment: { spoiler: false }, status: "pending_openai" });
  expect((await request(asset(pending.snapshotId), { headers: admin })).status).toBe(200);
  expect((await request(asset(pending.snapshotId), { headers: reviewer })).status).toBe(404);
  expect((await request(asset(pending.snapshotId))).status).toBe(404);
  expect((await request(asset(next.snapshotId))).status).toBe(200);
  approve(pending.snapshotId);
  expect((await request(asset(pending.snapshotId))).status).toBe(200);

  expect(
    (await request(`/comments/${submission.id}`, { method: "DELETE", headers: author })).status,
  ).toBe(200);
  expect((await request(asset(pending.snapshotId))).status).toBe(404);
});

it.each([
  { operation: "create", committed: false },
  { operation: "edit", committed: false },
  { operation: "create", committed: true },
  { operation: "edit", committed: true },
])(
  "cleans up a failed screenshot $operation only when D1 has no reference (committed=$committed)",
  async ({ operation, committed }) => {
    const form = new FormData();
    form.set("content", "Puzzle solution");
    form.set("file", new File(["image"], "solution.webp", { type: "image/webp" }));
    form.set("markerId", "marker-1");
    form.set("poiHash", "hash");
    form.set("poiType", "poi");
    form.set("parentSnapshotId", "A");
    mocks.ugcBucket.put.mockImplementation(async (key) => {
      vi.spyOn(database.db, "batch").mockImplementationOnce(async (statements) => {
        if (committed) {
          await database.batch(statements);
        }
        throw new Error("D1 write response unavailable");
      });
      return createMockR2Object({ key, size: 5 });
    });
    mocks.ugcBucket.delete.mockResolvedValue(undefined);

    const response = await request(operation === "edit" ? "/comments/comment/edit" : "/comments", {
      method: "POST",
      headers: author,
      body: form,
    });
    expect(response.status).toBe(500);
    expect(mocks.ugcBucket.put).toHaveBeenCalledTimes(1);
    const [key] = mocks.ugcBucket.put.mock.calls[0];
    const snapshot = database.sqlite
      .prepare("SELECT content FROM ugc_snapshots WHERE file_path=?")
      .get(key);
    if (committed) {
      expect(snapshot).toEqual({ content: "Puzzle solution" });
      expect(mocks.ugcBucket.delete).not.toHaveBeenCalled();
    } else {
      expect(snapshot).toBeUndefined();
      expect(mocks.ugcBucket.delete).toHaveBeenCalledExactlyOnceWith(key);
    }
  },
);

it("appends normalized content, queues the committed version and preserves author and flags", async () => {
  database.sqlite.exec(
    "INSERT INTO ugc_submission_flags (submission_id,user_id,active) VALUES ('comment','reviewer',1)",
  );
  const response = await edit({ content: "  Private B  ", parentSnapshotId: "A" }, admin);
  expect(response.status).toBe(200);
  const payload = (await response.json()) as { submission: { snapshotId: string } };
  expect(payload).toMatchObject({ submission: { id: "comment", status: "pending_openai" } });
  expect(
    database.sqlite
      .prepare("SELECT user_id,revision FROM ugc_submissions WHERE id='comment'")
      .get(),
  ).toEqual({ user_id: "author", revision: 2 });
  expect(
    database.sqlite
      .prepare("SELECT content,creator_user_id,review_status FROM ugc_snapshots WHERE id=?")
      .get(payload.submission.snapshotId),
  ).toEqual({ content: "Private B", creator_user_id: "admin", review_status: "pending_openai" });
  expect(database.sqlite.prepare("SELECT active FROM ugc_submission_flags").get()).toEqual({
    active: 1,
  });
  expect(mocks.autoModerationQueue.send).toHaveBeenCalledExactlyOnceWith({
    type: "moderation",
    submissionId: "comment",
    snapshotId: payload.submission.snapshotId,
    source: "upload",
    queuedAt: expect.any(String),
  });
  expect(
    (await edit({ content: "Private B", parentSnapshotId: payload.submission.snapshotId })).status,
  ).toBe(409);
});

it("validates permission and baseline before accepting a same-content no-op", async () => {
  expect((await edit({ content: "Published A" })).status).toBe(422);
  expect((await edit({ content: "Published A", parentSnapshotId: "A" }, reviewer)).status).toBe(
    403,
  );
  expect((await edit({ content: "Published A", parentSnapshotId: "old" })).status).toBe(409);
  const response = await edit({ content: "  Published A  ", parentSnapshotId: "A" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    submission: { snapshotId: "A", status: "active" },
  });
  expect(database.sqlite.prepare("SELECT count(*) AS count FROM ugc_snapshots").get()).toEqual({
    count: 1,
  });
  expect(mocks.autoModerationQueue.send).not.toHaveBeenCalled();
  expect(cache.purgeMarker).not.toHaveBeenCalled();
});

it.each(["pending_openai", "pending_audit", "rejected", "unknown", "deleted", "disabled"])(
  "rejects editing %s even when the body is unchanged",
  async (state) => {
    if (state === "deleted") {
      database.sqlite.exec("UPDATE ugc_submissions SET deleted_at='gone',deleted_by=user_id");
    } else if (state === "disabled") {
      database.sqlite.exec("UPDATE ugc_submissions SET deleted_at='gone',deleted_by='admin'");
    } else {
      database.sqlite.prepare("UPDATE ugc_snapshots SET review_status=?").run(state);
    }
    expect((await edit({ content: "Published A", parentSnapshotId: "A" })).status).toBe(409);
    expect(mocks.autoModerationQueue.send).not.toHaveBeenCalled();
  },
);

it("creates a fresh version when returning to historical text and retains the commit on queue failure", async () => {
  const first = await edit({ content: "Published B", parentSnapshotId: "A" });
  const { submission } = (await first.json()) as { submission: { snapshotId: string } };
  database.sqlite
    .prepare("UPDATE ugc_snapshots SET review_status='approved' WHERE id=?")
    .run(submission.snapshotId);
  mocks.autoModerationQueue.send.mockRejectedValueOnce(new Error("Queue unavailable"));
  expect(
    (await edit({ content: "Published A", parentSnapshotId: submission.snapshotId })).status,
  ).toBe(500);
  expect(database.sqlite.prepare("SELECT revision FROM ugc_submissions").get()).toEqual({
    revision: 3,
  });
  expect(
    database.sqlite
      .prepare(
        "SELECT content,review_status,moderation_queued_at FROM ugc_snapshots WHERE revision=3",
      )
      .get(),
  ).toEqual({
    content: "Published A",
    review_status: "pending_openai",
    moderation_queued_at: null,
  });
  expect(cache.purgeMarker).toHaveBeenCalledTimes(2);
});

it("does not edit a missing submission or an image", async () => {
  insertImageSnapshot(database.sqlite, { id: "image", userId: "author" });
  for (const id of ["missing", "image"]) {
    const response = await runWithAuthRequest(() =>
      createApp().request(
        `http://localhost/uploads/v1/comments/${id}/edit`,
        {
          method: "POST",
          headers: { ...author, "content-type": "application/json" },
          body: JSON.stringify({ content: "Changed", parentSnapshotId: "snapshot-image" }),
        },
        mocks.bindings,
      ),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "SUBMISSION_NOT_FOUND" });
  }
  expect(
    database.sqlite.prepare("SELECT revision FROM ugc_submissions WHERE id='image'").get(),
  ).toEqual({ revision: 1 });
  expect(mocks.autoModerationQueue.send).not.toHaveBeenCalled();
});

import { getRandom } from "@cloudflare/containers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createApp } from "@/app";
import { runWithAuthRequest } from "@/services/auth/betterAuth";
import { createMockBindings, createMockR2Object, type MockBindings } from "@/test/bindings";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertAuthenticatedUser, type SessionHeaders } from "@/test/fixtures/auth";
import { insertCommentSnapshot } from "@/test/fixtures/commentSnapshots";
import { insertImageSnapshot, lossyWebp } from "@/test/fixtures/imageSnapshots";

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
  mocks.bindings.COMMENT_ATTACHMENTS_ENABLED = "true";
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
  const file = new File([lossyWebp], "solution.webp", { type: "image/webp" });
  const form = new FormData();
  form.set("attachments", JSON.stringify([{ fileIndex: 0, spoiler: true }]));
  form.set("markerId", "marker-1");
  form.set("poiHash", "hash");
  form.set("poiType", "poi");
  form.set("content", "Solution here");
  form.set("parentId", "comment");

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
    submission: { id: string; snapshotId: string; attachments: { id: string }[] };
  };
  expect(submission).toMatchObject({
    parentId: "comment",
    attachments: [{ spoiler: true }],
    status: "pending_openai",
  });
  const key = mocks.ugcBucket.put.mock.calls[0][0];
  mocks.ugcBucket.get.mockImplementation(async () =>
    Object.assign(
      new Response("x") as Response & { body: ReadableStream },
      createMockR2Object({ key, size: 1, httpMetadata: { contentType: "image/webp" } }),
    ),
  );
  const asset = (snapshotId: string) =>
    `/comments/${submission.id}/snapshots/${snapshotId}/attachments/${submission.attachments[0].id}`;
  const context = `/comments/${submission.id}?markerId=marker-1`;
  const approve = (snapshotId: string) =>
    database.sqlite
      .prepare("UPDATE ugc_snapshots SET review_status='approved' WHERE id=?")
      .run(snapshotId);

  expect((await request(asset(submission.snapshotId))).status).toBe(404);
  expect((await request(asset(submission.snapshotId), { headers: author })).status).toBe(200);
  approve(submission.snapshotId);
  const published = await request(asset(submission.snapshotId));
  expect(published.headers.get("cache-control")).toBe("private, no-cache");
  const etag = published.headers.get("etag");
  expect(etag).toBeTruthy();
  const conditional = () =>
    request(asset(submission.snapshotId), { headers: { "if-none-match": etag! } });
  expect((await conditional()).status).toBe(304);
  expect(await (await request(context)).json()).toMatchObject({
    item: { path: [{ id: "comment" }, { id: submission.id, attachments: [{ spoiler: true }] }] },
  });

  const unmark = (headers: SessionHeaders) =>
    request(`/comments/${submission.id}/edit`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        content: "Solution here",
        parentSnapshotId: submission.snapshotId,
        attachments: [{ id: submission.attachments[0].id, spoiler: false }],
      }),
    });
  expect((await unmark(admin)).status).toBe(403);
  const edited = await unmark(author);
  expect(edited.status).toBe(200);
  const { submission: next } = (await edited.json()) as { submission: { snapshotId: string } };
  expect(next).toMatchObject({ attachments: [{ spoiler: false }], status: "pending_openai" });
  expect(next.snapshotId).not.toBe(submission.snapshotId);
  expect((await request(asset(next.snapshotId))).status).toBe(404);
  approve(next.snapshotId);
  expect((await conditional()).status).toBe(404);
  expect((await request(asset(submission.snapshotId))).status).toBe(404);
  expect((await request(asset(next.snapshotId))).status).toBe(200);
  expect(await (await request(context)).json()).toMatchObject({
    item: { path: [{ id: "comment" }, { id: submission.id, attachments: [{ spoiler: false }] }] },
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
  expect(pending).toMatchObject({ attachments: [{ spoiler: false }], status: "pending_openai" });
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

it.each([true, false])(
  "bounds the multipart body before storing a screenshot (declared length: %s)",
  async (declared) => {
    mocks.bindings.MAX_UPLOAD_BYTES = "64";
    const form = new FormData();
    form.set("attachments", JSON.stringify([{ fileIndex: 0, spoiler: true }]));
    form.set("content", "Solution");
    form.set(
      "file",
      new File([new Uint8Array(70 * 1024)], "solution.webp", { type: "image/webp" }),
    );
    form.set("markerId", "marker-1");
    form.set("poiHash", "hash");
    form.set("poiType", "poi");
    const response = await request("/comments", {
      method: "POST",
      headers: declared ? { ...author, "content-length": "75000" } : author,
      body: form,
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "UPLOAD_SIZE_INVALID" } });
    expect(mocks.ugcBucket.put).not.toHaveBeenCalled();
  },
);

it("checks the uploader and current version before processing a replacement", async () => {
  const form = new FormData();
  form.set("attachments", JSON.stringify([{ fileIndex: 0, spoiler: true }]));
  form.set("file", new File(["image"], "replacement.jpg", { type: "image/jpeg" }));
  form.set("content", "Updated solution");
  form.set("parentSnapshotId", "A");
  const replace = (headers: SessionHeaders) =>
    request("/comments/comment/edit", { method: "POST", headers, body: form });
  expect((await replace(admin)).status).toBe(403);
  form.set("parentSnapshotId", "previous");
  expect((await replace(author)).status).toBe(409);
  expect(getRandom).not.toHaveBeenCalled();
  expect(mocks.ugcBucket.put).not.toHaveBeenCalled();
});

it("rejects a prepared screenshot if the authenticated account changed", async () => {
  const form = new FormData();
  form.set("attachments", JSON.stringify([{ fileIndex: 0, spoiler: true }]));
  form.set("file", new File([lossyWebp], "solution.webp", { type: "image/webp" }));
  form.set("content", "Solution");
  form.set("expectedPublicUid", "another-account");
  form.set("markerId", "marker-1");
  form.set("poiHash", "hash");
  form.set("poiType", "poi");
  form.set("parentSnapshotId", "A");
  for (const path of ["/comments", "/comments/comment/edit"]) {
    const response = await request(path, { method: "POST", headers: author, body: form });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "COMMENT_ACCOUNT_CHANGED" } });
  }
  expect(mocks.ugcBucket.put).not.toHaveBeenCalled();
  expect(mocks.autoModerationQueue.send).not.toHaveBeenCalled();
});

it("discards a replacement if the baseline changes while the file is being stored", async () => {
  mocks.ugcBucket.put.mockImplementation(async (key) => {
    database.sqlite.prepare("UPDATE ugc_snapshots SET review_status='rejected' WHERE id='A'").run();
    return createMockR2Object({ key, size: 5 });
  });
  mocks.ugcBucket.delete.mockResolvedValue(undefined);
  const form = new FormData();
  form.set("attachments", JSON.stringify([{ fileIndex: 0, spoiler: true }]));
  form.set("file", new File([lossyWebp], "replacement.webp", { type: "image/webp" }));
  form.set("content", "Updated solution");
  form.set("parentSnapshotId", "A");
  const response = await request("/comments/comment/edit", {
    method: "POST",
    headers: author,
    body: form,
  });
  expect(response.status).toBe(409);
  expect(mocks.ugcBucket.delete).toHaveBeenCalledWith(mocks.ugcBucket.put.mock.calls[0][0]);
  expect(mocks.autoModerationQueue.send).not.toHaveBeenCalled();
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
    form.set("attachments", JSON.stringify([{ fileIndex: 0, spoiler: true }]));
    form.set("content", "Puzzle solution");
    form.set("file", new File([lossyWebp], "solution.webp", { type: "image/webp" }));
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
    expect(response.status).toBe(operation === "create" && committed ? 200 : 500);
    expect(mocks.ugcBucket.put).toHaveBeenCalledTimes(1);
    const [key] = mocks.ugcBucket.put.mock.calls[0];
    const snapshot = database.sqlite
      .prepare(
        "SELECT content FROM ugc_snapshots WHERE json_extract(attachments,'$[0].filePath')=?",
      )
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

function screenshotReply(clientRequestId: string) {
  const form = new FormData();
  form.set("attachments", JSON.stringify([{ fileIndex: 0, spoiler: true }]));
  form.set("clientRequestId", clientRequestId);
  form.set("content", "Solution");
  form.set("file", new File([lossyWebp], "answer.webp", { type: "image/webp" }));

  form.set("markerId", "marker-1");
  form.set("poiHash", "hash");
  form.set("poiType", "poi");
  form.set("parentId", "comment");
  return form;
}

it("replays a committed screenshot receipt and recovers queue delivery without another upload", async () => {
  const key = crypto.randomUUID();
  mocks.autoModerationQueue.send.mockRejectedValueOnce(new Error("queue unavailable"));
  mocks.ugcBucket.put.mockImplementationOnce(async (path) => {
    vi.spyOn(database.db, "batch").mockImplementationOnce(async (statements) => {
      await database.batch(statements);
      throw new Error("D1 response lost after commit");
    });
    return createMockR2Object({ key: path, size: 6 });
  });
  const post = () =>
    request("/comments", { method: "POST", headers: author, body: screenshotReply(key) });
  const first = await post();
  expect(first.status).toBe(200);
  const receipt = (await first.json()) as { submission: { id: string; snapshotId: string } };
  expect(receipt.submission).toMatchObject({
    parentId: "comment",
    depth: 1,
    attachments: [{ spoiler: true }],
  });
  const second = await post();
  expect(await second.json()).toEqual(receipt);
  expect(mocks.autoModerationQueue.send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      submissionId: receipt.submission.id,
      snapshotId: receipt.submission.snapshotId,
    }),
  );
  expect(await (await post()).json()).toEqual(receipt);
  expect(mocks.autoModerationQueue.send).toHaveBeenCalledTimes(2);
  expect(mocks.ugcBucket.put).toHaveBeenCalledTimes(1);
  expect(mocks.ugcBucket.delete).not.toHaveBeenCalled();
  expect(
    database.sqlite
      .prepare("SELECT submission_id AS id FROM ugc_snapshots WHERE client_request_id=?")
      .all(key),
  ).toEqual([{ id: receipt.submission.id }]);
});

it("reconciles the next retry when D1 cannot confirm a committed upload on the first request", async () => {
  const key = crypto.randomUUID();
  mocks.ugcBucket.put.mockImplementationOnce(async (path) => {
    vi.spyOn(database.db, "batch").mockImplementationOnce(async (statements) => {
      await database.batch(statements);
      database.hooks.beforeQuery = (sql) => {
        if (sql.includes("AS needsModeration")) {
          database.hooks.beforeQuery = undefined;
          throw new Error("receipt read unavailable");
        }
      };
      throw new Error("D1 response lost after commit");
    });
    return createMockR2Object({ key: path, size: 6 });
  });
  const post = () =>
    request("/comments", { method: "POST", headers: author, body: screenshotReply(key) });
  expect((await post()).status).toBe(500);
  expect(mocks.autoModerationQueue.send).not.toHaveBeenCalled();
  const retry = await post();
  expect(retry.status).toBe(200);
  const { submission } = (await retry.json()) as { submission: { id: string; snapshotId: string } };
  expect(
    database.sqlite
      .prepare("SELECT submission_id AS id FROM ugc_snapshots WHERE client_request_id=?")
      .all(key),
  ).toEqual([{ id: submission.id }]);
  expect(mocks.ugcBucket.put).toHaveBeenCalledTimes(1);
  expect(mocks.ugcBucket.delete).not.toHaveBeenCalled();
  expect(mocks.autoModerationQueue.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      submissionId: submission.id,
      snapshotId: submission.snapshotId,
    }),
  );
});

it.each([false, true])(
  "keeps one screenshot during concurrent retries (parent deleted after first insert: %s)",
  async (deleteParent) => {
    const key = crypto.randomUUID();
    let release!: () => void;
    const bothStored = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    mocks.ugcBucket.put.mockImplementation(async (path) => {
      if (++count === 2) {
        if (deleteParent) {
          vi.spyOn(database.db, "batch").mockImplementationOnce(
            async <T>(statements: D1PreparedStatement[]) => {
              const result = await database.batch<T>(statements);
              database.sqlite.exec(
                "UPDATE ugc_submissions SET deleted_at='removed',deleted_by=user_id WHERE id='comment'",
              );
              return result;
            },
          );
        }
        release();
      }
      await bothStored;
      return createMockR2Object({ key: path, size: 6 });
    });
    mocks.ugcBucket.delete.mockResolvedValue(undefined);
    const responses = await Promise.all([
      request("/comments", { method: "POST", headers: author, body: screenshotReply(key) }),
      request("/comments", { method: "POST", headers: author, body: screenshotReply(key) }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const [one, two] = await Promise.all(responses.map((response) => response.json()));
    expect(one).toEqual(two);
    const saved = database.sqlite
      .prepare(
        "SELECT json_extract(attachments,'$[0].filePath') AS file_path FROM ugc_snapshots WHERE attachments IS NOT NULL",
      )
      .all();
    expect(saved).toHaveLength(1);
    expect(mocks.ugcBucket.delete).toHaveBeenCalledTimes(1);
    const [discarded] = mocks.ugcBucket.delete.mock.calls[0];
    expect(discarded).not.toEqual(saved[0].file_path);
    expect(mocks.ugcBucket.put.mock.calls.map(([path]) => path).sort()).toEqual(
      [saved[0].file_path, discarded].sort(),
    );
  },
);

it("scopes JSON comment request IDs to the uploader and returns the original acceptance on replay", async () => {
  const key = crypto.randomUUID();
  const post = (headers: SessionHeaders, text: string) =>
    request("/comments", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        clientRequestId: key,
        markerId: "marker-1",
        poiHash: "hash",
        poiType: "poi",
        content: text,
      }),
    });
  const first = (await (await post(author, "First")).json()) as {
    submission: { id: string; snapshotId: string };
  };
  database.sqlite
    .prepare("UPDATE ugc_snapshots SET review_status='approved' WHERE id=?")
    .run(first.submission.snapshotId);
  expect(await (await post(author, "First")).json()).toEqual(first);
  const second = (await (await post(reviewer, "Other author")).json()) as typeof first;
  expect(second.submission.id).not.toBe(first.submission.id);
  expect(mocks.autoModerationQueue.send).toHaveBeenCalledTimes(2);
});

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

it("orders multiple images, reuses only this baseline's IDs and replays a mixed edit", async () => {
  mocks.ugcBucket.put.mockImplementation(async (key) =>
    createMockR2Object({ key, size: lossyWebp.length }),
  );
  const form = screenshotReply(crypto.randomUUID());
  form.append("file", new File([lossyWebp], "two.webp", { type: "image/webp" }));
  form.set(
    "attachments",
    JSON.stringify([
      { fileIndex: 1, spoiler: true },
      { fileIndex: 0, spoiler: false },
    ]),
  );
  const post = (body: FormData) =>
    request("/comments/comment/edit", { method: "POST", headers: author, body });
  form.set("parentSnapshotId", "A");
  const response = await post(form);
  expect(response.status).toBe(200);
  const receipt = (await response.json()) as {
    submission: { snapshotId: string; attachments: { id: string }[] };
  };
  const { snapshotId, attachments } = receipt.submission;
  expect(attachments).toEqual(
    [true, false].map((spoiler) => ({
      id: expect.any(String),
      spoiler,
      sourceSizeBytes: lossyWebp.length,
    })),
  );
  expect(mocks.ugcBucket.put.mock.calls.map(([key]) => key)).toEqual(
    attachments.map(({ id }) =>
      expect.stringMatching(new RegExp("^(?:_test/)?comment/comment/" + id + "\\.webp$")),
    ),
  );
  expect(await (await post(form)).json()).toEqual(receipt);
  expect(mocks.ugcBucket.put).toHaveBeenCalledTimes(2);
  database.sqlite
    .prepare("UPDATE ugc_snapshots SET review_status='approved' WHERE id=?")
    .run(snapshotId);
  const unchanged = await edit({
    content: form.get("content"),
    parentSnapshotId: snapshotId,
    attachments: attachments.map(({ id }, index) => ({ id, spoiler: index === 0 })),
  });
  expect(await unchanged.json()).toMatchObject({ submission: { snapshotId, status: "active" } });
  expect(mocks.autoModerationQueue.send).toHaveBeenCalledTimes(1);
  expect(
    (
      await edit({
        content: "edit",
        parentSnapshotId: snapshotId,
        attachments: [{ id: "foreign", spoiler: true }],
      })
    ).status,
  ).toBe(422);
  const mixed = screenshotReply(crypto.randomUUID());
  mixed.set("parentSnapshotId", snapshotId);
  mixed.set(
    "attachments",
    JSON.stringify([
      { id: attachments[1].id, spoiler: true },
      { fileIndex: 0, spoiler: false },
    ]),
  );
  const saved = await (await post(mixed)).json();
  expect(saved).toMatchObject({
    submission: { attachments: [{ id: attachments[1].id, spoiler: true }, { spoiler: false }] },
  });
  expect(await (await post(mixed)).json()).toEqual(saved);
  expect(mocks.ugcBucket.put).toHaveBeenCalledTimes(3);
});
it("blocks writes until the comment prefix is protected and cleans partial uploads", async () => {
  const form = screenshotReply(crypto.randomUUID());
  const post = () => request("/comments", { method: "POST", headers: author, body: form });
  mocks.bindings.COMMENT_ATTACHMENTS_ENABLED = "false";
  expect((await post()).status).toBe(503);
  expect(mocks.ugcBucket.put).not.toHaveBeenCalled();
  mocks.bindings.COMMENT_ATTACHMENTS_ENABLED = "true";
  form.append("file", new File([lossyWebp], "second.webp", { type: "image/webp" }));
  form.set(
    "attachments",
    JSON.stringify([0, 1].map((fileIndex) => ({ fileIndex, spoiler: false }))),
  );
  mocks.ugcBucket.put
    .mockImplementationOnce(async (key) => createMockR2Object({ key, size: lossyWebp.length }))
    .mockRejectedValueOnce(new Error("storage unavailable"));
  mocks.ugcBucket.delete.mockResolvedValue(undefined);
  expect((await post()).status).toBe(500);
  expect(mocks.ugcBucket.delete).toHaveBeenCalledWith(mocks.ugcBucket.put.mock.calls[0][0]);
  expect(mocks.autoModerationQueue.send).not.toHaveBeenCalled();
});

it("checks the whole gallery before storage and preserves immutable snapshot metadata", async () => {
  const files = Array.from({ length: 11 }, (_, fileIndex) => ({ fileIndex, spoiler: false }));
  const form = screenshotReply(crypto.randomUUID());
  const post = () => request("/comments", { method: "POST", headers: author, body: form });
  for (let i = 1; i < files.length; i++) {
    form.append("file", new File([lossyWebp], "extra.webp", { type: "image/webp" }));
  }
  form.set("attachments", JSON.stringify(files));
  expect((await post()).status).toBe(422);
  expect(mocks.ugcBucket.put).not.toHaveBeenCalled();
  form.delete("file");
  for (let i = 0; i < 10; i++) {
    form.append("file", new File([lossyWebp], "extra.webp", { type: "image/webp" }));
  }
  form.set("attachments", JSON.stringify(files.slice(0, 10)));
  mocks.ugcBucket.put.mockImplementation(async (key) =>
    createMockR2Object({ key, size: lossyWebp.length }),
  );
  const response = await post();
  expect(response.status).toBe(200);
  const { submission } = (await response.json()) as { submission: { snapshotId: string } };
  expect(mocks.ugcBucket.put).toHaveBeenCalledTimes(10);
  expect(() =>
    database.sqlite
      .prepare("UPDATE ugc_snapshots SET attachments=NULL WHERE id=?")
      .run(submission.snapshotId),
  ).toThrow(/immutable/);
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { onAppError } from "@/middleware/error-handler";
import { appendVersion } from "@/repositories/submission/appendVersion";
import {
  listManagementSubmissions,
  type ManagementPage,
} from "@/repositories/submission/managementReads";
import { createRoutes as createCommentReadRoutes } from "@/routes/uploads/commentReadRoutes";
import { createMockBindings, createMockR2Object } from "@/test/bindings";
import { insertSession, type SessionHeaders } from "@/test/fixtures/auth";
import {
  createSnapshotModerationFixture,
  type SnapshotModerationFixture,
} from "@/test/fixtures/management";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  exports: { PublicReadCache: { purgeMarker: async () => ({ success: true }) } },
}));
vi.mock("@upstash/redis", () => ({
  Redis: class {
    async get() {
      return null;
    }
    async set() {
      return "OK";
    }
    async eval() {
      return 1;
    }
  },
}));
vi.mock("@/lib/karma/karmaConfig.json", () => ({
  default: {
    levels: [
      { karma: 0, minPoints: 0 },
      { karma: 1, minPoints: 100 },
    ],
    scoreRules: {
      moderation: {
        approvedImage: 0,
        approvedComment: 0,
        rejectedSubmission: 0,
        approvedImageDailyBackoff: { halfRewardAtCount: 2, counterTtlSeconds: 3600 },
        approvedCommentDailyBackoff: { halfRewardAtCount: 2, counterTtlSeconds: 3600 },
      },
    },
    evaluation: {
      batchSize: 100,
      activity: { maxPassivePoints: 0, medianDays: 1 },
      decay: { inactiveAfterDays: 36500, penaltyAtMedianDays: 0, medianDays: 1 },
      quality: {
        imageApprovalBaseline: 0.5,
        imageApprovalWeight: 100,
        imageVolumeMedian: 1,
        minReviewedImages: 1,
      },
    },
  },
}));
let fixture: SnapshotModerationFixture;
beforeEach(() => {
  fixture = createSnapshotModerationFixture();
});
afterEach(() => {
  fixture.database.close();
  vi.restoreAllMocks();
});

it("keeps a stable management page order and full totals even past the last row", async () => {
  const headers = fixture.createReviewerSession("a", "paging-admin");
  const createdAt = "2026-10-13T12:00:00Z";
  fixture.submission({ id: "active", reviewStatus: "approved", createdAt });
  fixture.submission({ id: "pending-b", reviewStatus: "pending_openai", createdAt });
  fixture.submission({ id: "pending-a", reviewStatus: "pending_audit", createdAt });
  fixture.submission({ id: "rejected", reviewStatus: "rejected", createdAt });
  fixture.submission({ id: "flagged", reviewStatus: "approved", createdAt });
  fixture.database.sqlite.exec(`
    INSERT INTO ugc_submission_flags(submission_id,user_id) VALUES ('flagged','paging-admin');
    INSERT INTO ugc_snapshots_review_audit(id,snapshot_id,from_status,to_status,source,admin_user_id,note,created_at)
      VALUES ('older','snapshot-flagged','pending_audit','approved','admin','paging-admin','older','2026-10-13T12:00:00Z'),
        ('latest','snapshot-flagged','pending_audit','approved','admin','paging-admin','latest','2026-10-13T12:00:00Z');
  `);
  const readPage = async (query: string): Promise<ManagementPage> => {
    const response = await fixture.request(`/submissions?${query}`, { headers });
    expect(response.status).toBe(200);
    return response.json();
  };
  const first = await readPage("limit=2");
  expect(first.items.map(({ id }) => id)).toEqual(["pending-a", "pending-b"]);
  expect(first.nextOffset).toBe(2);
  const second = await readPage("limit=2&offset=2");
  expect(second.items.map(({ id }) => id)).toEqual(["flagged", "rejected"]);
  expect(second.items[0]).toMatchObject({
    status: "flagged",
    flagCount: 1,
    frontier: { snapshotId: "snapshot-flagged", reviewStatus: "approved" },
    publicSnapshot: { snapshotId: "snapshot-flagged" },
    latestReviewAudit: { id: "latest", note: "latest" },
  });
  expect(second.nextOffset).toBe(4);
  const pastEnd = await readPage("limit=2&offset=20");
  expect(pastEnd).toMatchObject({ items: [], offset: 20, nextOffset: null, stats: first.stats });
  expect(pastEnd.stats).toMatchObject({
    total: 5,
    byKind: [{ kind: "comment", count: 5 }],
    byStatus: [
      { status: "active", count: 1 },
      { status: "flagged", count: 1 },
      { status: "pending_audit", count: 1 },
      { status: "pending_openai", count: 1 },
      { status: "stale", count: 1 },
    ],
  });
  const filtered = await readPage(
    "reviewStatus=approved&kind=comment&authorId=author&limit=1&offset=1",
  );
  expect(filtered).toMatchObject({
    items: [{ id: "active" }],
    nextOffset: null,
    stats: { total: 2, byReviewStatus: [{ reviewStatus: "approved", count: 2 }] },
  });
});

it("uses the date range index for both the page and totals without losing UTC boundary rows", async () => {
  const { database } = fixture;
  for (const [id, createdAt] of [
    ["before", "2026-12-18T23:59:59.999Z"],
    ["start", "2026-12-19 00:00:00"],
    ["end", "2026-12-27T02:00:00+02:00"],
    ["after", "2026-12-27T00:00:00.001Z"],
  ] as const) {
    fixture.submission({ id, createdAt });
  }
  database.queries.length = 0;
  const range = {
    createdFrom: "2026-12-19T00:00:00Z",
    createdTo: "2026-12-27T00:00:00Z",
    limit: 1,
  };
  const first = await listManagementSubmissions(database.db, range);
  expect(first).toMatchObject({ items: [{ id: "start" }], stats: { total: 2 }, nextOffset: 1 });
  expect(database.queries).toHaveLength(2);
  for (const query of database.queries) {
    expect(database.explain(query)).toContain("idx_ugc_moderation_created");
  }
  const second = await listManagementSubmissions(database.db, { ...range, offset: 1 });
  expect(second).toMatchObject({ items: [{ id: "end" }], stats: first.stats, nextOffset: null });
});

it("excludes deleted pending revisions but retains a single report entry for multiple reporters", async () => {
  fixture.createReviewerSession("a", "admin-a");
  fixture.createReviewerSession("a", "admin-b");
  fixture.submission({ id: "removed", reviewStatus: "pending_audit" });
  fixture.submission({ id: "live", reviewStatus: "pending_openai" });
  fixture.database.sqlite.exec(`
    UPDATE ugc_submissions SET deleted_at=CURRENT_TIMESTAMP,deleted_by='admin-a' WHERE id='removed';
    INSERT INTO ugc_submission_flags(submission_id,user_id) VALUES
      ('removed','admin-a'), ('removed','admin-b');
  `);
  const queue = await listManagementSubmissions(fixture.database.db, {
    statuses: ["pending_audit", "pending_openai"],
  });
  expect(queue).toMatchObject({ items: [{ id: "live" }], stats: { total: 1 } });
  const reports = await listManagementSubmissions(fixture.database.db, { mode: "reports" });
  expect(reports).toMatchObject({
    items: [{ id: "removed", status: "stale", flagCount: 2 }],
    stats: { total: 1 },
  });
});

it("finds older rejected reports independently of queue filters and keeps direct lookups exact", async () => {
  fixture.createReviewerSession("a", "report-admin");
  fixture.submission({ id: "old", reviewStatus: "rejected", createdAt: "2026-01-01T00:00:00Z" });
  fixture.submission({ id: "new", reviewStatus: "approved", createdAt: "2026-02-01T00:00:00Z" });
  fixture.database.sqlite.exec(`
    INSERT INTO ugc_submission_flags(submission_id,user_id,active)
    VALUES ('old','report-admin',1),('new','report-admin',0);
  `);
  const reports = await listManagementSubmissions(fixture.database.db, {
    mode: "reports",
    statuses: ["active"],
    createdFrom: "2026-02-01",
    reviewStatus: "approved",
  });
  expect(reports).toMatchObject({
    items: [{ id: "old", status: "stale", flagCount: 1 }],
    stats: { total: 1 },
    nextOffset: null,
  });
  const direct = await listManagementSubmissions(fixture.database.db, {
    submissionId: "new",
    mode: "reports",
    offset: 100,
  });
  expect(direct).toMatchObject({
    items: [{ id: "new", status: "active", flagCount: 0 }],
    stats: { total: 1 },
    limit: 1,
    offset: 0,
    nextOffset: null,
  });
});

it("returns a committed admin revision after queue delivery even when delivery bookkeeping fails", async () => {
  fixture.submission({ id: "comment", reviewStatus: "approved" });
  const headers = fixture.createReviewerSession("a", "admin");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fixture.database.sqlite.exec(`CREATE TEMP TRIGGER fail_queue_marker
    BEFORE UPDATE OF moderation_queued_at ON ugc_snapshots
    BEGIN SELECT RAISE(ABORT,'queue marker unavailable'); END`);

  const response = await fixture.request("/submissions/comment/revisions", {
    method: "POST",
    headers,
    body: { expectedSnapshotId: "snapshot-comment", content: "Corrected directions" },
  });

  expect(response.status).toBe(200);
  const payload = (await response.json()) as { submission: { snapshotId: string } };
  expect(fixture.storedSnapshot("comment")).toMatchObject({
    id: payload.submission.snapshotId,
    content: "Corrected directions",
    review_status: "pending_openai",
    moderation_queued_at: null,
  });
  expect(fixture.messages.moderation).toEqual([
    expect.objectContaining({
      submissionId: "comment",
      snapshotId: payload.submission.snapshotId,
      source: "upload",
    }),
  ]);
});

it("deletes and restores independently of review, audits each change, and rejects stale restoration", async () => {
  fixture.submission({ id: "comment", reviewStatus: "rejected" });
  const headers = fixture.createReviewerSession("a", "admin");
  const deleted = await fixture.request("/submissions/comment/delete", {
    method: "POST",
    headers,
    body: { expectedSnapshotId: "snapshot-comment", expectedLifecycleVersion: 0 },
  });
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toMatchObject({
    outcome: "committed",
    deletedBy: "admin",
    lifecycleVersion: 1,
  });
  const restore = (version: number) =>
    fixture.request("/submissions/comment/restore", {
      method: "POST",
      headers,
      body: { expectedLifecycleVersion: version },
    });
  expect((await restore(0)).status).toBe(409);
  expect((await restore(1)).status).toBe(200);
  expect(fixture.storedSnapshot("comment")).toMatchObject({ review_status: "rejected" });
  expect(fixture.storedSubmission("comment")).toMatchObject({
    deleted_at: null,
    deleted_by: null,
    lifecycle_version: 2,
  });
  expect(
    fixture.database.sqlite
      .prepare("SELECT action,actor_user_id FROM ugc_submission_audit ORDER BY rowid")
      .all(),
  ).toEqual([
    { action: "deleted", actor_user_id: "admin" },
    { action: "restored", actor_user_id: "admin" },
  ]);
  expect(fixture.authorPoints()).toBe(20);
  expect(fixture.notificationMessages()).toEqual([]);
});

it("audits each cleared report under one operation, with no phantom events on repeat", async () => {
  fixture.submission({ id: "comment", reviewStatus: "rejected" });
  const headers = fixture.createReviewerSession("a", "admin");
  fixture.createReviewerSession("n", "reporter");
  fixture.database.sqlite.exec(
    "INSERT INTO ugc_submission_flags(submission_id,user_id) VALUES ('comment','admin'),('comment','reporter')",
  );
  const clear = () =>
    fixture.request("/comment/status", {
      method: "PATCH",
      headers,
      body: { action: "clear_flags" },
    });
  expect((await clear()).status).toBe(200);
  expect((await clear()).status).toBe(200);
  const rows = fixture.database.sqlite
    .prepare(
      "SELECT action,reporter_user_id,actor_user_id,operation_id FROM ugc_submission_flag_audit ORDER BY reporter_user_id",
    )
    .all();
  expect(rows).toEqual([
    {
      action: "cleared",
      reporter_user_id: "admin",
      actor_user_id: "admin",
      operation_id: expect.any(String),
    },
    {
      action: "cleared",
      reporter_user_id: "reporter",
      actor_user_id: "admin",
      operation_id: expect.any(String),
    },
  ]);
  expect(rows[0].operation_id).toBe(rows[1].operation_id);
  expect(
    fixture.database.sqlite.prepare("SELECT SUM(active) AS count FROM ugc_submission_flags").get(),
  ).toEqual({ count: 0 });
  expect(() => fixture.database.sqlite.exec("DELETE FROM ugc_submission_flag_audit")).toThrow(
    /immutable/,
  );
});

it("corrects a historical review without reordering versions or replaying rewards, and prevents stale overrides", async () => {
  fixture.submission({ id: "comment", reviewStatus: "approved" });
  const headers = fixture.createReviewerSession("a", "admin");
  fixture.database.sqlite
    .exec(`INSERT INTO ugc_snapshots(id,submission_id,kind,revision,content,review_status,creator_user_id)
    VALUES ('B','comment','comment',2,'Rejected edit','rejected','author');
    UPDATE ugc_submissions SET revision=2,deleted_at='2026-01-01',deleted_by='author' WHERE id='comment'`);
  const act = (decision: string, version = 0) =>
    fixture.request("/submissions/comment/snapshots/snapshot-comment/review", {
      method: "PATCH",
      headers,
      body: { decision, expectedReviewStatus: "approved", expectedReviewVersion: version },
    });
  expect((await act("pending_audit")).status).toBe(422);
  expect((await act("rejected")).status).toBe(200);
  expect((await act("approved")).status).toBe(409);
  expect(fixture.storedSubmission("comment")).toMatchObject({ revision: 2, deleted_by: "author" });
  expect(fixture.storedSnapshot("comment")).toMatchObject({ id: "B", review_status: "rejected" });
  expect(fixture.authorPoints()).toBe(20);
  expect(fixture.notificationMessages()).toEqual([]);
  expect(fixture.reviewAudits()).toEqual([
    expect.objectContaining({
      snapshot_id: "snapshot-comment",
      from_status: "approved",
      to_status: "rejected",
      admin_user_id: "admin",
    }),
  ]);
  const reviewer = fixture.createReviewerSession("p", "reviewer");
  expect(
    (
      await fixture.request("/submissions/comment/snapshots/B/review", {
        method: "PATCH",
        headers: reviewer,
        body: { decision: "approved", expectedReviewStatus: "rejected", expectedReviewVersion: 0 },
      })
    ).status,
  ).toBe(403);
});

it("appends an admin correction while deleted, conflicts during pending review, and reuses historical content", async () => {
  fixture.submission({ id: "comment", reviewStatus: "rejected" });
  const headers = fixture.createReviewerSession("a", "admin");
  fixture.database.sqlite.exec(
    "UPDATE ugc_submissions SET deleted_at='2026-01-01',deleted_by='author'",
  );
  const append = (body: unknown) =>
    fixture.request("/submissions/comment/revisions", { method: "POST", headers, body });
  const response = await append({
    expectedSnapshotId: "snapshot-comment",
    content: "Corrected directions",
  });
  expect(response.status).toBe(200);
  const payload = (await response.json()) as { submission: { snapshotId: string } };
  expect(fixture.storedSnapshot("comment")).toMatchObject({
    content: "Corrected directions",
    review_status: "pending_openai",
    creator_user_id: "admin",
    creation_source: "admin",
    baseline_snapshot_id: "snapshot-comment",
  });
  expect(fixture.storedSubmission("comment")).toMatchObject({ revision: 2, deleted_by: "author" });
  expect(fixture.messages.moderation).toEqual([]);
  expect(
    (
      await append({
        expectedSnapshotId: payload.submission.snapshotId,
        content: "Another correction",
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await fixture.request(
        `/submissions/comment/snapshots/${payload.submission.snapshotId}/review`,
        {
          method: "PATCH",
          headers,
          body: {
            decision: "rejected",
            expectedReviewStatus: "pending_openai",
            expectedReviewVersion: 0,
          },
        },
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await append({
        expectedSnapshotId: payload.submission.snapshotId,
        sourceSnapshotId: "snapshot-comment",
      })
    ).status,
  ).toBe(200);
  expect(fixture.storedSnapshot("comment")).toMatchObject({
    revision: 3,
    content: "Content comment",
    source_snapshot_id: "snapshot-comment",
  });
  expect(fixture.authorPoints()).toBe(20);
});

it("exposes bounded object histories and historical snapshots only to administrators", async () => {
  fixture.submission({ id: "comment", reviewStatus: "unknown" });
  const headers = fixture.createReviewerSession("a", "admin");
  await fixture.request("/submissions/comment/snapshots/snapshot-comment/review", {
    method: "PATCH",
    headers,
    body: { decision: "approved", expectedReviewStatus: "unknown", expectedReviewVersion: 0 },
  });
  const page = await fixture.request("/submissions/comment/history?limit=1", { headers });
  expect(page.status).toBe(200);
  const history = (await page.json()) as {
    items: Array<{ object: string; action: string }>;
    nextCursor: string;
  };
  expect(history.items).toEqual([
    expect.objectContaining({ object: "snapshot", action: "reviewed" }),
  ]);
  expect(history.nextCursor).toEqual(expect.any(String));
  const next = await fixture.request(
    `/submissions/comment/history?limit=1&cursor=${encodeURIComponent(history.nextCursor)}`,
    { headers },
  );
  expect(((await next.json()) as { items: unknown[] }).items).toHaveLength(1);
  const snapshots = await fixture.request("/submissions/comment/snapshots?limit=1", { headers });
  expect(await snapshots.json()).toMatchObject({
    items: [{ snapshotId: "snapshot-comment", reviewVersion: 1, reviewStatus: "approved" }],
  });
  const detail = await fixture.request("/submissions/comment", { headers });
  expect(await detail.json()).toMatchObject({
    item: { id: "comment", deletedAt: null, deletedBy: null, lifecycleVersion: 0 },
  });
  const reviewer = fixture.createReviewerSession("p", "reviewer");
  expect(
    (await fixture.request("/submissions/comment/history", { headers: reviewer })).status,
  ).toBe(403);
  expect((await fixture.request("/submissions/missing/history", { headers })).status).toBe(404);
});

it("serves only a live pending screenshot to reviewers and records each spoiler choice", async () => {
  fixture.submission({ id: "comment", reviewStatus: "approved" });
  const reviewer = fixture.createReviewerSession("p", "reviewer");
  const admin = fixture.createReviewerSession("a", "admin");
  const reader = fixture.createReviewerSession("n", "reader");
  const mocks = createMockBindings({ DB: fixture.env.DB });
  fixture.env.UGC_BUCKET = mocks.bindings.UGC_BUCKET;
  const filePath = "comment/comment/example.webp";
  const image = {
    id: "example",
    filePath,
    mimeType: "image/webp",
    sizeBytes: 3,
    sourceSizeBytes: 3,
  };
  const edit = {
    actorId: "author",
    mode: "owner_edit" as const,
    submissionId: "comment",
    change: { type: "text" as const, content: "Solution" },
  };
  await appendVersion(fixture.env.DB, {
    ...edit,
    parentSnapshotId: "snapshot-comment",
    snapshotId: "plain",
    attachments: [{ ...image, spoiler: false }],
  });
  expect(
    (
      await fixture.request("/comment/status", {
        method: "PATCH",
        headers: reviewer,
        body: { action: "approve", snapshotId: "plain", expectedReviewStatus: "pending_openai" },
      })
    ).status,
  ).toBe(200);
  await appendVersion(fixture.env.DB, {
    ...edit,
    parentSnapshotId: "plain",
    snapshotId: "spoiler",
    attachments: [{ ...image, spoiler: true }],
  });

  const path = "/pending/comment/snapshots/spoiler/attachments/example";
  expect((await fixture.request(path)).status).toBe(401);
  expect((await fixture.request(path, { headers: reader })).status).toBe(403);
  expect(
    (
      await fixture.request("/pending/comment/snapshots/plain/attachments/example", {
        headers: reviewer,
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await fixture.request("/pending/other/snapshots/spoiler/attachments/example", {
        headers: reviewer,
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await fixture.request("/submissions/comment/snapshots/plain/file?attachmentId=example", {
        headers: reviewer,
      })
    ).status,
  ).toBe(403);
  expect(mocks.ugcBucket.get).not.toHaveBeenCalled();

  const queue = await fixture.request("/pending?submissionId=comment", { headers: reviewer });
  expect(await queue.json()).toMatchObject({
    items: [
      {
        frontier: { snapshotId: "spoiler", attachments: [{ id: "example", spoiler: true }] },
        publicSnapshot: { snapshotId: "plain", attachments: [{ id: "example", spoiler: false }] },
      },
    ],
  });
  const history = await fixture.request("/submissions/comment/snapshots", { headers: admin });
  expect(await history.json()).toMatchObject({
    items: [
      { snapshotId: "spoiler", attachments: [{ id: "example", spoiler: true }] },
      { snapshotId: "plain", attachments: [{ id: "example", spoiler: false }] },
      { snapshotId: "snapshot-comment", attachments: [] },
    ],
  });
  mocks.ugcBucket.get.mockImplementation(async () =>
    Object.assign(
      new Response("img") as Response & { body: ReadableStream },
      createMockR2Object({ key: filePath, size: 3 }),
    ),
  );
  const screenshot = await fixture.request(path, { headers: reviewer });
  expect(screenshot.status).toBe(200);
  expect(screenshot.headers.get("cache-control")).toBe("private, no-store");
  expect(screenshot.headers.get("content-type")).toBe("image/webp");
  expect(await screenshot.text()).toBe("img");
  const reads = createCommentReadRoutes().onError(onAppError);
  const read = (path: string, headers?: SessionHeaders) =>
    reads.request(path, { headers }, fixture.env);
  const owner = insertSession(fixture.database.sqlite, { userId: "author" }).headers;
  const context = "/comments/comment?markerId=marker-1";
  const previousFile = "/comments/comment/snapshots/plain/attachments/example";
  const editedFile = "/comments/comment/snapshots/spoiler/attachments/example";
  expect(await (await read(context, reader)).json()).toMatchObject({
    item: {
      path: [
        {
          id: "comment",
          snapshotId: "plain",
          content: "Solution",
          attachments: [{ spoiler: false }],
        },
      ],
    },
  });
  expect((await read(previousFile, reader)).status).toBe(200);
  expect((await read(editedFile, owner)).status).toBe(200);
  expect((await read(editedFile, reader)).status).toBe(404);
  expect(
    (
      await fixture.request("/comment/status", {
        method: "PATCH",
        headers: reviewer,
        body: { action: "reject", snapshotId: "spoiler", expectedReviewStatus: "pending_openai" },
      })
    ).status,
  ).toBe(200);
  const readsBeforeDenial = mocks.ugcBucket.get.mock.calls.length;
  const hidden = await read(context, reader);
  expect(hidden.status).toBe(200);
  const hiddenContext = (await hidden.json()) as { item: { path: unknown[] } };
  expect(hiddenContext.item.path).toEqual([
    {
      type: "placeholder",
      id: "comment",
      markerId: "marker-1",
      parentId: null,
      depth: 0,
      replyCount: 0,
      replies: [],
    },
  ]);
  expect((await read(previousFile)).status).toBe(404);
  expect((await read(previousFile, reader)).status).toBe(404);
  expect((await read(editedFile, owner)).status).toBe(404);
  expect((await read(editedFile, reader)).status).toBe(404);
  expect((await fixture.request(path, { headers: reviewer })).status).toBe(404);
  expect(mocks.ugcBucket.get).toHaveBeenCalledTimes(readsBeforeDenial);
});

it("preserves image bytes when correcting a caption and authorizes historical files before storage access", async () => {
  fixture.submission({
    id: "image",
    kind: "image",
    reviewStatus: "approved",
    filePath: "images/original.webp",
  });
  const headers = fixture.createReviewerSession("a", "admin");
  const mocks = createMockBindings({ DB: fixture.env.DB });
  fixture.env.UGC_BUCKET = mocks.bindings.UGC_BUCKET;
  const response = await fixture.request("/submissions/image/revisions", {
    method: "POST",
    headers,
    body: { expectedSnapshotId: "snapshot-image", content: "A corrected caption" },
  });
  expect(response.status).toBe(200);
  expect(fixture.storedSnapshot("image")).toMatchObject({
    revision: 2,
    file_path: "images/original.webp",
    content: "A corrected caption",
    creation_source: "admin",
  });
  expect(fixture.messages.moderation).toEqual([
    expect.objectContaining({
      submissionId: "image",
      snapshotId: fixture.storedSnapshot("image")!.id,
    }),
  ]);
  const path = "/submissions/image/snapshots/snapshot-image/file";
  expect((await fixture.request(path)).status).toBe(401);
  const reviewer = fixture.createReviewerSession("p", "reviewer");
  expect((await fixture.request(path, { headers: reviewer })).status).toBe(403);
  expect(
    (await fixture.request("/submissions/image/snapshots/wrong/file", { headers })).status,
  ).toBe(404);
  expect(mocks.ugcBucket.get).not.toHaveBeenCalled();
  const imageResponse = new Response("img");
  mocks.ugcBucket.get.mockResolvedValue({
    ...createMockR2Object({
      key: "images/original.webp",
      size: 3,
      httpMetadata: { contentType: "image/webp" },
    }),
    body: imageResponse.body!,
    bodyUsed: false,
    arrayBuffer: () => imageResponse.arrayBuffer(),
    bytes: () => imageResponse.bytes(),
    text: () => imageResponse.text(),
    json: () => imageResponse.json(),
    blob: () => imageResponse.blob(),
  });
  const file = await fixture.request(path, { headers });
  expect(file.status).toBe(200);
  expect(file.headers.get("cache-control")).toBe("private, no-store");
  expect(await file.text()).toBe("img");
});

it("detects review status changes away and back and rolls state back when lifecycle audit fails", async () => {
  fixture.submission({ id: "comment", reviewStatus: "approved" });
  const headers = fixture.createReviewerSession("a", "admin");
  const review = (
    decision: "approved" | "rejected",
    status: "approved" | "rejected",
    version: number,
  ) =>
    fixture.request("/submissions/comment/snapshots/snapshot-comment/review", {
      method: "PATCH",
      headers,
      body: { decision, expectedReviewStatus: status, expectedReviewVersion: version },
    });
  expect((await review("rejected", "approved", 0)).status).toBe(200);
  expect((await review("approved", "rejected", 1)).status).toBe(200);
  expect((await review("rejected", "approved", 0)).status).toBe(409);
  fixture.database.sqlite.exec(
    "CREATE TEMP TRIGGER fail_lifecycle BEFORE INSERT ON ugc_submission_audit BEGIN SELECT RAISE(ABORT,'audit failed'); END",
  );
  expect(
    (
      await fixture.request("/submissions/comment/delete", {
        method: "POST",
        headers,
        body: { expectedSnapshotId: "snapshot-comment", expectedLifecycleVersion: 0 },
      })
    ).status,
  ).toBe(500);
  expect(fixture.storedSubmission("comment")).toMatchObject({
    deleted_at: null,
    lifecycle_version: 0,
  });
  expect(fixture.database.sqlite.prepare("SELECT * FROM ugc_submission_audit").all()).toEqual([]);
});

it("keeps scheduled karma evaluation unchanged after an administrative review correction", async () => {
  fixture.submission({ id: "image", kind: "image", reviewStatus: "approved" });
  fixture.database.sqlite.exec("UPDATE users SET points=100,karma=1 WHERE id='author'");
  const headers = fixture.createReviewerSession("a", "admin");
  const evaluate = () => fixture.request("/karma/run-once", { method: "POST", headers });
  expect((await evaluate()).status).toBe(200);
  expect(
    fixture.database.sqlite.prepare("SELECT karma FROM users WHERE id='author'").get(),
  ).toEqual({ karma: 1 });
  expect(
    (
      await fixture.request("/submissions/image/snapshots/snapshot-image/review", {
        method: "PATCH",
        headers,
        body: { decision: "rejected", expectedReviewStatus: "approved", expectedReviewVersion: 0 },
      })
    ).status,
  ).toBe(200);
  expect((await evaluate()).status).toBe(200);
  expect(
    fixture.database.sqlite.prepare("SELECT karma,points FROM users WHERE id='author'").get(),
  ).toEqual({ karma: 1, points: 100 });
  expect(
    (
      await fixture.request("/submissions/image/delete", {
        method: "POST",
        headers,
        body: { expectedSnapshotId: "snapshot-image", expectedLifecycleVersion: 0 },
      })
    ).status,
  ).toBe(200);
  expect((await evaluate()).status).toBe(200);
  expect(
    (
      await fixture.request("/submissions/image/restore", {
        method: "POST",
        headers,
        body: { expectedLifecycleVersion: 1 },
      })
    ).status,
  ).toBe(200);
  const edited = await fixture.request("/submissions/image/revisions", {
    method: "POST",
    headers,
    body: { expectedSnapshotId: "snapshot-image", content: "A corrected caption" },
  });
  const revision = (await edited.json()) as { submission: { snapshotId: string } };
  expect(edited.status).toBe(200);
  expect(
    (
      await fixture.request("/image/status", {
        method: "PATCH",
        headers,
        body: {
          action: "reject",
          snapshotId: revision.submission.snapshotId,
          expectedReviewStatus: "pending_openai",
        },
      })
    ).status,
  ).toBe(200);
  expect((await evaluate()).status).toBe(200);
  expect(
    fixture.database.sqlite.prepare("SELECT karma,points FROM users WHERE id='author'").get(),
  ).toEqual({ karma: 1, points: 100 });
});

it("prevents a delayed legacy disable from undoing restoration and accepts the refreshed lifecycle token", async () => {
  fixture.submission({ id: "comment", reviewStatus: "approved" });
  const headers = fixture.createReviewerSession("a", "admin");
  const disable = (version?: number) =>
    fixture.request("/comment/status", {
      method: "PATCH",
      headers,
      body: {
        action: "disable",
        snapshotId: "snapshot-comment",
        ...(version === undefined ? {} : { expectedLifecycleVersion: version }),
      },
    });
  expect((await disable()).status).toBe(200);
  expect(
    (
      await fixture.request("/submissions/comment/restore", {
        method: "POST",
        headers,
        body: { expectedLifecycleVersion: 1 },
      })
    ).status,
  ).toBe(200);
  expect((await disable()).status).toBe(409);
  expect((await disable(2)).status).toBe(200);
});

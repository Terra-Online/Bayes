import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { markNotificationsRead } from "@/repositories/notifications";
import {
  getDuplicateImageMarkerSummary,
  listDuplicateImageMarkers,
  listDuplicateMarkerImages,
} from "@/repositories/submission-duplicates";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertCommentSnapshot } from "@/test/fixtures/commentSnapshots";
import { insertImageSnapshot } from "@/test/fixtures/imageSnapshots";
import { insertNotification } from "@/test/fixtures/notifications";
import { insertUser } from "@/test/fixtures/users";

import { getVisibleCommentsByIds } from "./commentTranslation";
import { getPublicCommentContextById } from "./getPublicComment";
import { listVisibleImageCountsByMarker } from "./imageCoverage";
import {
  listActiveCommentsByMarker,
  listCommentViewerStateByMarker,
  listUserCommentsByMarker,
} from "./listComments";
import {
  listActiveImagesByMarker,
  listImageViewerReactionsByMarker,
  listUserImagesByMarker,
} from "./listImages";
import type { SnapshotReviewStatus } from "./types";

interface SubmissionScenarioOptions {
  parentId?: string;
  depth?: number;
  kind?: "comment" | "image";
  reviewStatus?: SnapshotReviewStatus;
  filePath?: string;
}

describe("public read SQL under D1 limits", () => {
  let connection: TestDatabase;
  const markerIds = Array.from({ length: 100 }, (_, index) => `marker-${index}`);

  beforeEach(() => {
    connection = createTestDatabase();

    insertUser(connection.sqlite, {
      uid: "viewer",
      uid_number: 1,
      uid_suffix: "test",
      nickname: "Viewer",
      avt: 1,
    });
    insertUser(connection.sqlite, { uid: "other-user" });
    insertUser(connection.sqlite, { uid: "another-user" });
  });

  afterEach(() => connection.close());

  function seedSubmission(
    id: string,
    markerId: string,
    options: SubmissionScenarioOptions = {},
  ): void {
    const base = {
      id,
      markerId,
      userId: "viewer",
      content: "content",
      reviewStatus: options.reviewStatus ?? "approved",
      createdAt: "2026-09-05",
    };
    if (options.kind === "image") {
      insertImageSnapshot(connection.sqlite, {
        ...base,
        filePath: options.filePath ?? `prod/${id}.webp`,
      });
    } else {
      insertCommentSnapshot(connection.sqlite, {
        ...base,
        parentId: options.parentId,
        depth: options.depth,
      });
    }
  }

  it("binds a single marker and a single reaction id as text even when they look numeric", async () => {
    seedSubmission("image-1", "00012", { kind: "image" });
    seedSubmission("elsewhere", "12", { kind: "image" });
    seedSubmission("00009", "00012");
    seedSubmission("9", "12");
    connection.sqlite.exec(`
      INSERT INTO ugc_submission_votes(submission_id,user_id,value,active)
        VALUES ('00009','viewer',1,1),('9','viewer',-1,1);
      INSERT INTO ugc_submission_upvotes(submission_id,user_id,active)
        VALUES ('image-1','viewer',1);
    `);
    const scope = {
      userId: "viewer",
      viewerUserId: "viewer",
      markerIds: [" 00012 ", "00012", ""],
      assetBaseUrl: "https://assets.example",
      privateAssetBaseUrl: "https://private.example",
    };
    const { db, queries } = connection;
    const start = queries.length;
    expect(await listActiveImagesByMarker(db, scope)).toMatchObject([{ id: "image-1" }]);
    expect(await listUserImagesByMarker(db, scope)).toMatchObject([{ id: "image-1" }]);
    expect(await listActiveCommentsByMarker(db, scope)).toMatchObject([{ id: "00009" }]);
    expect(await listUserCommentsByMarker(db, scope)).toMatchObject([{ id: "00009" }]);
    const comments = await listCommentViewerStateByMarker(db, {
      ...scope,
      submissionIds: ["00009", "00009"],
    });
    const images = await listImageViewerReactionsByMarker(db, {
      ...scope,
      submissionIds: ["image-1"],
    });
    expect([...comments.reactions.keys()]).toEqual(["00009"]);
    expect([...images.keys()]).toEqual(["image-1"]);
    const lookups = queries.slice(start);
    expect(lookups).toHaveLength(7);
    for (const { sql, values } of lookups) {
      expect(values).toContain("00012");
      expect(sql).not.toMatch(/json_(?:each|extract)\s*\(\?[123]/i);
    }
  });

  it("keeps escaped, unicode and multi-marker selections on the original JSON path", async () => {
    const markerId = '路径/"quoted\\point';
    seedSubmission("special", markerId);
    seedSubmission("normal", "12");
    const { db, queries } = connection;
    expect(await listActiveCommentsByMarker(db, { markerId })).toMatchObject([{ id: "special" }]);
    expect(queries.at(-1)?.values[0]).toBe(JSON.stringify([markerId]));
    const both = await listActiveCommentsByMarker(db, { markerIds: [markerId, "12"] });
    expect(both.map((row) => row.id).sort()).toEqual(["normal", "special"]);
    expect(queries.at(-1)?.values[0]).toBe(JSON.stringify([markerId, "12"]));
  });

  it("treats image namespace prefixes literally in public, private and viewer reads", async () => {
    // An underscore is a SQL LIKE wildcard unless escaped; a namespace also
    // ends at a slash, so neither xtest nor _test-other belongs to _test.
    for (const [id, filePath] of [
      ["test", "_test/image.webp"],
      ["similar", "xtest/image.webp"],
      ["sibling", "_test-other/image.webp"],
    ]) {
      seedSubmission(id, "marker-1", { kind: "image", filePath });
      connection.sqlite
        .prepare("INSERT INTO ugc_submission_flags (submission_id, user_id) VALUES (?, 'viewer')")
        .run(id);
    }
    const base = {
      markerId: "marker-1",
      assetBaseUrl: "https://assets.example",
      privateAssetBaseUrl: "https://private.example",
      userId: "viewer",
    };
    for (const [scope, ids] of [
      [{ pathPrefix: "_test" }, ["test"]],
      [{ excludePathPrefix: "_test" }, ["sibling", "similar"]],
    ] as const) {
      expect(
        (await listActiveImagesByMarker(connection.db, { ...base, ...scope }))
          .map((item) => item.id)
          .sort(),
      ).toEqual([...ids]);
      expect(
        (await listUserImagesByMarker(connection.db, { ...base, ...scope }))
          .map((item) => item.id)
          .sort(),
      ).toEqual([...ids]);
      expect(
        [
          ...(
            await listImageViewerReactionsByMarker(connection.db, {
              ...base,
              ...scope,
              markerIds: ["marker-1"],
              submissionIds: ["test", "similar", "sibling"],
            })
          ).keys(),
        ].sort(),
      ).toEqual([...ids]);
    }
    expect(
      await getDuplicateImageMarkerSummary(connection.db, {
        markerId: "marker-1",
        pathPrefix: "_test",
      }),
    ).toBeNull();
    expect(
      await listDuplicateImageMarkers(connection.db, { ...base, pathPrefix: "_test" }),
    ).toEqual({ items: [], total: 0 });
    // A single image is counted but is not shown as a duplicate candidate.
    expect(
      await listDuplicateMarkerImages(connection.db, { ...base, pathPrefix: "_test" }),
    ).toEqual({ items: [], total: 1 });
    expect(
      await getDuplicateImageMarkerSummary(connection.db, {
        markerId: "marker-1",
        excludePathPrefix: "_test",
      }),
    ).toEqual({ markerId: "marker-1", imageCount: 2 });
    expect(
      await listDuplicateImageMarkers(connection.db, { ...base, excludePathPrefix: "_test" }),
    ).toMatchObject({
      total: 1,
      items: [{ markerId: "marker-1", imageCount: 2, latestImage: { id: "similar" } }],
    });
    const duplicates = await listDuplicateMarkerImages(connection.db, {
      ...base,
      excludePathPrefix: "_test",
    });
    expect(duplicates.total).toBe(2);
    expect(duplicates.items.map((item) => item.id).sort()).toEqual(["sibling", "similar"]);
    expect(await listVisibleImageCountsByMarker(connection.db, { pathPrefix: "_test" })).toEqual([
      { markerId: "marker-1", imageCount: 1 },
    ]);
    expect(
      await listVisibleImageCountsByMarker(connection.db, { excludePathPrefix: "_test" }),
    ).toEqual([{ markerId: "marker-1", imageCount: 2 }]);
  });

  it("collapses verified copies before paging and restores the next eligible copy on deletion", async () => {
    for (const [id, userId, markerId, filePath] of [
      ["original", "viewer", "m", "a.webp"],
      ["copy", "viewer", "m", "b.webp"],
      ["another", "other-user", "m", "c.webp"],
      ["other-point", "viewer", "other", "d.webp"],
      ["test", "viewer", "m", "_test/e.webp"],
    ] as const) {
      insertImageSnapshot(connection.sqlite, {
        id,
        userId,
        markerId,
        filePath,
        createdAt: id === "copy" ? "2026-11-11" : "2026-11-09",
      });
      connection.sqlite
        .prepare("INSERT INTO ugc_image_hashes VALUES (?,?)")
        .run(filePath, "f".repeat(64));
    }
    const page = {
      markerId: "m",
      userId: "viewer",
      assetBaseUrl: "https://assets.example",
      privateAssetBaseUrl: "https://private.example",
      excludePathPrefix: "_test",
      limit: 2,
    };
    const { db } = connection;
    expect(await listActiveImagesByMarker(db, page)).toMatchObject([
      { id: "original" },
      { id: "another" },
    ]);
    expect(await listUserImagesByMarker(db, page)).toMatchObject([{ id: "original" }]);
    expect(
      await listActiveImagesByMarker(db, { ...page, markerIds: ["m", "other"] }),
    ).toMatchObject([{ id: "original" }, { id: "another" }, { id: "other-point" }]);
    expect(
      await listActiveImagesByMarker(db, {
        markerId: "m",
        assetBaseUrl: page.assetBaseUrl,
        pathPrefix: "_test",
      }),
    ).toMatchObject([{ id: "test" }]);
    connection.sqlite.exec(
      "UPDATE ugc_submissions SET deleted_at=CURRENT_TIMESTAMP WHERE id='original'",
    );
    expect(await listActiveImagesByMarker(db, page)).toMatchObject([
      { id: "copy" },
      { id: "another" },
    ]);
  });

  it("applies visibility and scope before each point's image limit, even with tied timestamps", async () => {
    for (const marker of ["left", "right"]) {
      for (const suffix of ["a", "b", "c", "d", "e"]) {
        const id = `${marker}-${suffix}`;
        seedSubmission(id, marker, {
          kind: "image",
          reviewStatus: suffix === "d" ? "pending_audit" : "approved",
          filePath: suffix === "e" ? `_test/${id}.webp` : `prod/${id}.webp`,
        });
      }
    }
    connection.sqlite.exec(`
      INSERT INTO ugc_submission_upvotes (submission_id, user_id, active)
        VALUES ('left-c','viewer',1), ('left-c','other-user',0);
      INSERT INTO ugc_submission_flags (submission_id, user_id, active)
        VALUES ('left-c','viewer',1), ('left-c','other-user',1);
    `);
    const options = {
      userId: "viewer",
      viewerUserId: "viewer",
      assetBaseUrl: "https://assets.example",
      privateAssetBaseUrl: "https://private.example",
      excludePathPrefix: "_test",
      limit: 2,
    };
    const left = { ...options, markerIds: ["left", " left "] };
    const visible = await listActiveImagesByMarker(connection.db, left);
    const owned = await listUserImagesByMarker(connection.db, left);
    expect(visible).toMatchObject([
      {
        id: "left-c",
        upvoted: true,
        upvoteCount: 1,
        flagged: true,
        flagCount: 2,
        status: "flagged",
      },
      { id: "left-b", upvoted: false, upvoteCount: 0, flagged: false, flagCount: 0 },
    ]);
    expect(owned).toMatchObject([
      { id: "left-d", status: "pending_audit", url: "https://private.example/prod/left-d.webp" },
      { id: "left-c", status: "flagged", url: "https://assets.example/prod/left-c.webp" },
    ]);
    const both = { ...options, markerIds: ["right", "left"] };
    expect(await listActiveImagesByMarker(connection.db, both)).toEqual([
      ...visible,
      ...(await listActiveImagesByMarker(connection.db, { ...options, markerId: "right" })),
    ]);
    expect(await listUserImagesByMarker(connection.db, both)).toEqual([
      ...owned,
      ...(await listUserImagesByMarker(connection.db, { ...options, markerId: "right" })),
    ]);
  });

  it("loads 100 markers and more than 100 reply roots without excess SQL parameters", async () => {
    for (const markerId of markerIds) {
      for (const suffix of ["a", "b"]) {
        const rootId = `${markerId}-${suffix}`;
        seedSubmission(rootId, markerId);
        seedSubmission(`${rootId}-reply`, markerId, { parentId: rootId, depth: 1 });
      }
    }
    const comments = await listActiveCommentsByMarker(connection.db, {
      markerIds,
      limit: 2,
      replyLimit: 3,
      viewerUserId: "viewer",
    });
    expect(comments).toHaveLength(200);
    for (const comment of comments) {
      expect(comment.replyCount).toBe(1);
      expect(comment.replies).toHaveLength(1);
    }
    expect(connection.queries).toHaveLength(1);
    for (const query of connection.queries) {
      expect(query.values).toHaveLength(4);
    }
  });

  it("preserves vote ranking, nested replies, visibility, and indexed reaction lookups", async () => {
    seedSubmission("root-low", "marker-1");
    seedSubmission("root-high", "marker-1");
    seedSubmission("reply", "marker-1", { parentId: "root-high", depth: 1 });
    seedSubmission("nested", "marker-1", { parentId: "reply", depth: 2 });
    seedSubmission("hidden", "marker-1", {
      parentId: "root-high",
      depth: 1,
      reviewStatus: "pending_audit",
    });
    seedSubmission("unrelated", "outside");
    connection.sqlite.exec(`
      INSERT INTO ugc_submission_votes (submission_id, user_id, value, active)
        VALUES ('root-high', 'viewer', 1, 1), ('reply', 'viewer', -1, 1), ('unrelated', 'viewer', 1, 1);
      INSERT INTO ugc_submission_flags (submission_id, user_id, active) VALUES ('root-high', 'viewer', 1);
    `);
    const comments = await listActiveCommentsByMarker(connection.db, {
      markerId: "marker-1",
      limit: 1,
      replyLimit: 3,
      viewerUserId: "viewer",
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      id: "root-high",
      score: 1,
      viewerVote: 1,
      flagged: true,
      replyCount: 1,
    });
    expect(comments[0]!.replies[0]).toMatchObject({ id: "reply", score: -1, replyCount: 1 });
    expect(comments[0]!.replies[0]!.replies.map((reply) => reply.id)).toEqual(["nested"]);
    for (const query of connection.queries) {
      const detail = connection.explain(query);
      expect(detail).not.toMatch(/SCAN ugc_submission_(votes|flags)\b/);
      expect(detail).toMatch(/idx_ugc_(comment_parent|kind_poi_parent_created)/);
    }
  });

  it("supports 100 markers for private lists and viewer overlays", async () => {
    seedSubmission("public-comment", "marker-99");
    seedSubmission("pending-comment", "marker-99", { reviewStatus: "pending_audit" });
    seedSubmission("public-image", "marker-99", { kind: "image" });
    seedSubmission("test-image", "marker-99", { kind: "image", filePath: "_test/image.webp" });
    connection.sqlite.exec(`
      INSERT INTO ugc_submission_votes (submission_id, user_id, value, active) VALUES ('public-comment', 'viewer', 1, 1);
      INSERT INTO ugc_submission_upvotes (submission_id, user_id, active) VALUES ('public-image', 'viewer', 1);
    `);
    const scope = {
      markerIds,
      userId: "viewer",
      excludePathPrefix: "_test",
      submissionIds: ["public-comment", "public-image", "test-image"],
    };
    const images = await listActiveImagesByMarker(connection.db, {
      ...scope,
      assetBaseUrl: "https://assets.example",
      viewerUserId: "viewer",
    });
    expect(images.map((image) => image.id)).toEqual(["public-image"]);
    expect(images[0]!.upvoted).toBe(true);
    const privateImages = await listUserImagesByMarker(connection.db, {
      ...scope,
      assetBaseUrl: "https://assets.example",
      privateAssetBaseUrl: "https://private.example",
    });
    expect(privateImages.map((image) => image.id)).toEqual(["public-image"]);
    expect(
      (await listImageViewerReactionsByMarker(connection.db, scope)).get("public-image")?.upvoted,
    ).toBe(true);
    expect(await listUserCommentsByMarker(connection.db, scope)).toHaveLength(2);
    const state = await listCommentViewerStateByMarker(connection.db, scope);
    expect(state.pendingComments.map((comment) => comment.id)).toEqual(["pending-comment"]);
    expect(state.reactions.get("public-comment")?.viewerVote).toBe(1);
    for (const query of connection.queries.filter((entry) => entry.sql.includes("ranked_images"))) {
      const detail = connection.explain(query);
      expect(detail).not.toContain("idx_ugc_submission_upvotes_active_created");
      expect(detail).toContain(
        "SEARCH ugc_submission_upvotes USING INDEX sqlite_autoindex_ugc_submission_upvotes_1 (submission_id=?)",
      );
    }
  });

  it("counts direct visible replies without loading reply trees when the limit is zero", async () => {
    seedSubmission("root", "marker-1");
    seedSubmission("reply", "marker-1", { parentId: "root", depth: 1 });
    seedSubmission("nested", "marker-1", { parentId: "reply", depth: 2 });
    seedSubmission("hidden", "marker-1", { parentId: "root", depth: 1, reviewStatus: "unknown" });
    const comments = await listActiveCommentsByMarker(connection.db, {
      markerId: "marker-1",
      replyLimit: 0,
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ id: "root", replyCount: 1, replies: [] });
    expect(connection.queries).toHaveLength(1);
    expect(connection.queries[0]!.values).toHaveLength(3);
  });

  it("preserves per-parent branch limits and ordering after pruning hidden branches", async () => {
    seedSubmission("root", "marker-1");
    for (const suffix of ["a", "b", "c"]) {
      seedSubmission(`reply-${suffix}`, "marker-1", { parentId: "root", depth: 1 });
      seedSubmission(`nested-${suffix}`, "marker-1", { parentId: "reply-a", depth: 2 });
    }
    seedSubmission("hidden", "marker-1", {
      parentId: "root",
      depth: 1,
      reviewStatus: "pending_audit",
    });
    seedSubmission("hidden-child", "marker-1", { parentId: "hidden", depth: 2 });
    seedSubmission("excluded-child", "marker-1", { parentId: "reply-c", depth: 2 });
    const comments = await listActiveCommentsByMarker(connection.db, {
      markerId: "marker-1",
      replyLimit: 2,
    });
    expect(comments[0]!.replyCount).toBe(4);
    expect(comments[0]!.replies.map((reply) => reply.id)).toEqual(["hidden", "reply-a"]);
    expect(comments[0]!.replies[1]!.replyCount).toBe(3);
    expect(comments[0]!.replies[1]!.replies.map((reply) => reply.id)).toEqual([
      "nested-a",
      "nested-b",
    ]);
    // Hidden connectors preserve their descendants; paginated-out branches stay absent.
    expect(comments[0]!.replies[0]).toMatchObject({
      type: "placeholder",
      id: "hidden",
      replies: [{ id: "hidden-child" }],
    });
    expect(JSON.stringify(comments)).not.toContain("excluded-child");
  });

  it("skips empty image reactions but still loads the viewer's pending comments", async () => {
    seedSubmission("pending", "marker-1", { reviewStatus: "pending_audit" });
    const payload = { userId: "viewer", markerIds: ["marker-1"], submissionIds: [] };
    expect(await listImageViewerReactionsByMarker(connection.db, payload)).toEqual(new Map());
    expect(connection.queries).toHaveLength(0);
    const state = await listCommentViewerStateByMarker(connection.db, payload);
    expect(state.pendingComments.map((comment) => comment.id)).toEqual(["pending"]);
    expect(state.reactions.size).toBe(0);
    expect(connection.queries).toHaveLength(1);
  });

  it("limits single-point pending lookups to the owner's point or the pending index", async () => {
    connection.sqlite.exec(`
      WITH RECURSIVE sequence(number) AS (
        SELECT 1 UNION ALL SELECT number + 1 FROM sequence WHERE number < 10000
      )
      INSERT INTO ugc_submissions (id, poi_id, user_id, kind, created_at, poi_hash, poi_type)
        SELECT 'history-' || number, 'marker-1', 'viewer', 'comment', '2026-09-05', 'hash', 'poi'
        FROM sequence;
      INSERT INTO ugc_snapshots (id,submission_id,kind,revision,content,review_status,creator_user_id)
        SELECT 'snapshot-' || id,id,kind,1,'content','approved',user_id FROM ugc_submissions;
    `);
    seedSubmission("pending", "marker-1", { reviewStatus: "pending_openai" });
    const state = await listCommentViewerStateByMarker(connection.db, {
      userId: "viewer",
      markerIds: ["marker-1"],
      submissionIds: [],
    });
    expect(state.pendingComments.map((comment) => comment.id)).toEqual(["pending"]);
    const query = connection.queries[0]!;
    const detail = connection.explain(query);
    expect(detail).toContain("idx_ugc_snapshots_one_pending");
    // An index on the owner alone would also visit their other points and images.
    expect(detail).toMatch(
      /idx_ugc_user_kind_poi_created \(user_id=\? AND kind=\? AND poi_id=\?\)|SCAN r USING INDEX idx_ugc_snapshots_one_pending/,
    );
    expect(detail).not.toContain("idx_ugc_user_created");
    expect(detail).not.toMatch(/SCAN ugc_submissions\b/);
  });

  it("limits viewer reactions to returned IDs without leaking hidden, wrong-scope, or other-user state", async () => {
    for (const kind of ["image", "comment"] as const) {
      seedSubmission(`${kind}-shown`, "marker-1", { kind });
      seedSubmission(`${kind}-omitted`, "marker-1", { kind });
      seedSubmission(`${kind}-hidden`, "marker-1", { kind, reviewStatus: "unknown" });
      seedSubmission(`${kind}-outside`, "outside", { kind });
    }
    seedSubmission("test-image", "marker-1", { kind: "image", filePath: "_test/image.webp" });
    connection.sqlite.exec(`
      INSERT INTO ugc_submission_flags (submission_id, user_id, active)
        SELECT id, 'viewer', 1 FROM ugc_submissions;
      INSERT INTO ugc_submission_votes (submission_id, user_id, value, active) VALUES ('comment-shown', 'other-user', 1, 1);
      INSERT INTO ugc_submission_upvotes (submission_id, user_id, active) VALUES ('image-shown', 'other-user', 1);
    `);
    const payload = {
      userId: "viewer",
      markerIds: ["marker-1"],
      excludePathPrefix: "_test",
      submissionIds: [
        "image-shown",
        "image-hidden",
        "image-outside",
        "test-image",
        "comment-shown",
        "comment-hidden",
        "comment-outside",
      ],
    };
    expect(await listImageViewerReactionsByMarker(connection.db, payload)).toEqual(
      new Map([["image-shown", { flagged: true, upvoted: false }]]),
    );
    const state = await listCommentViewerStateByMarker(connection.db, payload);
    expect(state.reactions).toEqual(new Map([["comment-shown", { flagged: true, viewerVote: 0 }]]));
    // Comment viewer state first loads pending comments, then reactions.
    const [imageReactionsQuery, , commentReactionsQuery] = connection.queries;
    for (const query of [imageReactionsQuery!, commentReactionsQuery!]) {
      const detail = connection.explain(query);
      expect(detail).toContain("SEARCH s USING INDEX sqlite_autoindex_ugc_submissions_1 (id=?)");
    }
  });

  it("checks translation visibility with one narrow submission lookup and no author join", async () => {
    seedSubmission("shown", "marker-1");
    seedSubmission("flagged", "marker-1", { reviewStatus: "approved" });
    connection.sqlite.exec(
      "INSERT INTO ugc_submission_flags (submission_id,user_id) VALUES ('flagged','other-user')",
    );
    seedSubmission("hidden", "marker-1", { reviewStatus: "pending_audit" });
    seedSubmission("image", "marker-1", { kind: "image" });
    const comments = await getVisibleCommentsByIds(connection.db, [
      "shown",
      "flagged",
      "hidden",
      "image",
      "missing",
      "shown",
    ]);
    expect(comments.sort((first, second) => first.id.localeCompare(second.id))).toEqual([
      { id: "flagged", snapshotId: "snapshot-flagged", content: "content" },
      { id: "shown", snapshotId: "snapshot-shown", content: "content" },
    ]);
    expect(connection.queries).toHaveLength(1);
    expect(connection.queries[0]!.sql).not.toMatch(/JOIN users|s\.\*/);
  });

  it.each(["requested", "empty"])(
    "keeps %s comment reads bounded with competing production indexes and no ANALYZE",
    async (markerId) => {
      connection.sqlite.exec(`
      WITH RECURSIVE sequence(number) AS (
        SELECT 1 UNION ALL SELECT number + 1 FROM sequence WHERE number < 10000
      )
      INSERT INTO ugc_submissions (id, poi_id, user_id, kind, comment_depth, created_at, poi_hash, poi_type)
        SELECT 'outside-' || number, 'outside', 'viewer', 'comment', 0, '2026-09-05', 'hash', 'poi'
        FROM sequence;
      INSERT INTO ugc_snapshots (id,submission_id,kind,revision,content,review_status,creator_user_id)
        SELECT 'snapshot-' || id,id,kind,1,'content','approved',user_id FROM ugc_submissions;
      INSERT INTO ugc_submission_votes (submission_id, user_id, value, active)
        SELECT id, 'viewer', 1, 1 FROM ugc_submissions;
    `);
      seedSubmission("selected-root", "requested");
      seedSubmission("selected-reply", "requested", { parentId: "selected-root", depth: 1 });
      const result = await listActiveCommentsByMarker(connection.db, {
        markerId,
        limit: 1,
        replyLimit: 1,
      });
      expect(result).toHaveLength(markerId === "requested" ? 1 : 0);
      const query = connection.queries[0]!;
      const detail = connection.explain(query);
      expect(detail).not.toContain("idx_ugc_submission_votes_active_created");
      expect(detail).not.toMatch(/SCAN s USING INDEX|SCAN ugc_submissions\b/);
      expect(detail).toContain("SEARCH s USING INDEX sqlite_autoindex_ugc_submissions_1 (id=?)");
      expect(detail).toMatch(
        /SEARCH s USING (?:COVERING )?INDEX idx_ugc_(?:comment_parent|kind_poi_parent_created) .*parent_id=\?/,
      );
    },
  );

  it("reads path and reply scores by submission while preserving viewer votes and hidden parents", async () => {
    seedSubmission("hidden", "point", { reviewStatus: "pending_audit" });
    seedSubmission("shown", "point", { parentId: "hidden", depth: 1 });
    seedSubmission("negative", "point", { parentId: "shown", depth: 2 });
    seedSubmission("zero", "point", { parentId: "shown", depth: 2 });
    seedSubmission("elsewhere", "other");
    connection.sqlite.exec(`
      INSERT INTO ugc_submission_votes (submission_id, user_id, value, active) VALUES
        ('shown', 'viewer', 1, 1), ('shown', 'other-user', 1, 1),
        ('negative', 'viewer', -1, 1), ('zero', 'viewer', 1, 0),
        ('elsewhere', 'viewer', 1, 1);
    `);
    const context = await getPublicCommentContextById(connection.db, {
      id: "shown",
      markerId: "point",
      viewerUserId: "viewer",
    });
    expect(context?.path).toMatchObject([
      { id: "hidden", type: "placeholder" },
      { id: "shown", score: 2, viewerVote: 1 },
    ]);
    expect(context?.path[0]).not.toHaveProperty("content");
    expect(context?.path[0]).not.toHaveProperty("author");
    expect(context?.replies).toMatchObject([
      { id: "negative", score: -1, viewerVote: -1 },
      { id: "zero", score: 0, viewerVote: 0 },
    ]);
    expect(connection.queries).toHaveLength(2);
    for (const query of connection.queries) {
      const detail = connection.explain(query);
      expect(detail).not.toContain("idx_ugc_submission_votes_active_created");
      expect(detail).toContain(
        "SEARCH ugc_submission_votes USING INDEX sqlite_autoindex_ugc_submission_votes_1 (submission_id=?)",
      );
    }
  });

  it("marks 100 notification ids without crossing recipient/category boundaries", async () => {
    for (const notificationId of markerIds) {
      insertNotification(connection.sqlite, {
        id: notificationId,
        recipientUserId: "viewer",
        category: "community",
      });
    }
    insertNotification(connection.sqlite, {
      id: "other-user",
      recipientUserId: "another-user",
      category: "community",
    });
    insertNotification(connection.sqlite, {
      id: "other-category",
      recipientUserId: "viewer",
      category: "system",
    });
    expect(
      await markNotificationsRead(connection.db, {
        userId: "viewer",
        category: "community",
        ids: markerIds,
      }),
    ).toBe(100);
    expect(
      await markNotificationsRead(connection.db, {
        userId: "viewer",
        category: "community",
        ids: ["other-user", "other-category"],
      }),
    ).toBe(0);
    expect(
      connection.sqlite
        .prepare("SELECT COUNT(*) AS count FROM notifications WHERE read_at IS NULL")
        .get()?.count,
    ).toBe(2);
    for (const query of connection.queries) {
      expect(query.values).toHaveLength(4);
    }
  });
});

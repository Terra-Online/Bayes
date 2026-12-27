import {
  publicCommentRows,
  ownerCommentRows,
  pendingCommentRows,
  retainedCommentRows,
} from "./commentReadSql";
import { bindIdList, pageMarkerIds } from "./idList";
import { publicCommentNodeFromRow, userCommentFromRow } from "./mapper";
import type { PublicCommentNode, UserSubmissionComment, ViewerVoteValue } from "./types";

export interface CommentViewerReaction {
  viewerVote: ViewerVoteValue;
  flagged: boolean;
}

export interface CommentViewerState {
  pendingComments: UserSubmissionComment[];
  reactions: Map<string, CommentViewerReaction>;
}

// Aggregate only the selected page, including the common empty pending page.
const voteScore = `(
  SELECT SUM(value) FROM ugc_submission_votes INDEXED BY sqlite_autoindex_ugc_submission_votes_1
  WHERE submission_id = s.id AND active = 1
)`;
const flagCount = `(SELECT COUNT(*) FROM ugc_submission_flags WHERE submission_id = s.id AND active = 1) AS flag_count`;
const commentCounts = `COALESCE(${voteScore}, 0) AS score, ${flagCount}`;
const commentFields = `s.id, s.kind, s.poi_id, s.poi_hash, s.poi_type, s.user_id,
  s.snapshot_id, s.content, s.attachments, s.parent_id, s.comment_depth,
  s.deleted_at, s.review_status, s.created_at,
  u.id AS submitter_uid, u.uid_number AS user_uid_number, u.uid_suffix AS user_uid_suffix,
  u.role AS user_role, u.karma AS user_karma, u.nickname AS user_nickname, u.avt AS user_avt`;

function buildCommentTree(
  roots: PublicCommentNode[],
  replies: PublicCommentNode[],
  replyLimit: number,
): PublicCommentNode[] {
  if (replies.length === 0) {
    return roots;
  }
  const commentById = new Map<string, PublicCommentNode>();
  for (const root of roots) {
    commentById.set(root.id, root);
  }
  for (const reply of replies) {
    commentById.set(reply.id, reply);
  }

  for (const reply of replies) {
    const parent = reply.parentId ? commentById.get(reply.parentId) : undefined;
    if (!parent) {
      continue;
    }
    if (parent.replies.length < replyLimit) {
      parent.replies.push(reply);
    }
  }

  return roots;
}

export async function listActiveCommentsByMarker(
  db: D1Database,
  payload: {
    markerId?: string;
    markerIds?: string[];
    limit?: number;
    replyLimit?: number;
    viewerUserId?: string;
  },
): Promise<PublicCommentNode[]> {
  const markerIds = pageMarkerIds(payload);
  if (markerIds.length === 0) {
    return [];
  }

  const limit = Math.min(Math.max(payload.limit ?? 20, 1), 50);
  const replyLimit = Math.min(Math.max(payload.replyLimit ?? 3, 0), 10);
  const viewerSelect = payload.viewerUserId
    ? `,
         COALESCE(vv.value, 0) AS viewer_vote,
         CASE WHEN vf.user_id IS NULL THEN 0 ELSE 1 END AS viewer_flagged`
    : "";
  const viewerJoin = payload.viewerUserId
    ? `
       LEFT JOIN ugc_submission_votes vv ON vv.submission_id = s.id AND vv.user_id = ?4 AND vv.active = 1
       LEFT JOIN ugc_submission_flags vf ON vf.submission_id = s.id AND vf.user_id = ?4 AND vf.active = 1`
    : "";
  const viewerBindings = payload.viewerUserId ? [payload.viewerUserId] : [];

  // Roots with replies can be hidden connectors. With replies disabled,
  // only visible roots can occupy a page slot.
  const markers = bindIdList(markerIds, "?1");
  const rootSource = replyLimit > 0 ? "ugc_submissions" : "comment_rows";
  const visibleRoot =
    replyLimit > 0 ? "s.id IN (SELECT id FROM retained_comments)" : "s.snapshot_id IS NOT NULL";
  const result = await db
    .prepare(
      `WITH RECURSIVE ${publicCommentRows}, ${retainedCommentRows(markers.members)},
       root_candidates AS MATERIALIZED (
         SELECT s.id, s.poi_id, s.created_at, COALESCE(${voteScore}, 0) AS score
         FROM ${rootSource} s
         WHERE s.poi_id IN (${markers.members})
           AND s.kind = 'comment'
           AND s.comment_depth = 0
           AND s.parent_id IS NULL
           AND ${visibleRoot}
       ),
       selected_roots AS MATERIALIZED (
         SELECT *
         FROM (
           SELECT
             *,
             ROW_NUMBER() OVER (PARTITION BY poi_id ORDER BY score DESC, created_at DESC, id DESC) AS poi_rank
           FROM root_candidates
         )
         WHERE poi_rank <= ?2
       ),
       reply_candidates AS MATERIALIZED (
         SELECT s.id, s.parent_id,
           ROW_NUMBER() OVER (PARTITION BY s.parent_id ORDER BY s.created_at ASC, s.id ASC) AS reply_rank
         FROM retained_comments r JOIN ugc_submissions s ON s.id=r.id
         WHERE r.parent_id IS NOT NULL
       ),
       selected_comments(id, root_rank, traversal_depth, root_score) AS (
         SELECT id, poi_rank, 0, score FROM selected_roots
         UNION ALL
         SELECT child.id, NULL, parent.traversal_depth+1, NULL
         FROM selected_comments parent JOIN reply_candidates child ON child.parent_id=parent.id
         WHERE child.reply_rank<=?3 AND parent.traversal_depth<64
       )
       SELECT
         ${commentFields},
         COALESCE(selected.root_score, ${voteScore}, 0) AS score,
         ${flagCount},
         (SELECT COUNT(*) FROM ugc_submissions child
          WHERE child.parent_id = s.id
            AND child.kind = 'comment'
            AND child.id IN (SELECT id FROM retained_comments)) AS reply_count
         ${viewerSelect}
       FROM selected_comments selected
       CROSS JOIN comment_rows s ON s.id = selected.id
       ${viewerJoin}
       LEFT JOIN users u ON u.id = s.user_id
       ORDER BY (selected.root_rank IS NULL) ASC,
         CASE WHEN selected.root_rank IS NOT NULL THEN s.poi_id END ASC,
         selected.root_rank ASC, s.comment_depth ASC, s.parent_id ASC, s.created_at ASC, s.id ASC`,
    )
    .bind(markers.value, limit, replyLimit, ...viewerBindings)
    .all<Record<string, unknown>>();

  const roots: PublicCommentNode[] = [];
  const replies: PublicCommentNode[] = [];
  for (const row of result.results ?? []) {
    const comment = publicCommentNodeFromRow(row, payload.viewerUserId);
    (comment.parentId === null ? roots : replies).push(comment);
  }
  return buildCommentTree(roots, replies, replyLimit);
}

export async function listUserCommentsByMarker(
  db: D1Database,
  payload: {
    userId: string;
    markerId?: string;
    markerIds?: string[];
    limit?: number;
  },
): Promise<UserSubmissionComment[]> {
  const markerIds = pageMarkerIds(payload);
  if (markerIds.length === 0) {
    return [];
  }

  const limit = Math.min(Math.max(payload.limit ?? 50, 1), 200);
  const markers = bindIdList(markerIds, "?2");
  const result = await db
    .prepare(
      `WITH ${ownerCommentRows}, selected_comments AS MATERIALIZED (
         SELECT *
         FROM comment_rows
         WHERE user_id = ?1
           AND poi_id IN (${markers.members})
           AND kind = 'comment'
         ORDER BY created_at DESC, id DESC
         LIMIT ?3
       )
       SELECT ${commentFields}, ${commentCounts}
       FROM selected_comments s
       LEFT JOIN users u ON u.id = s.user_id
       ORDER BY s.created_at DESC, s.id DESC`,
    )
    .bind(payload.userId, markers.value, limit)
    .all<Record<string, unknown>>();

  return (result.results ?? []).map((row) => userCommentFromRow(row));
}

export async function listCommentViewerStateByMarker(
  db: D1Database,
  payload: {
    userId: string;
    markerIds: string[];
    submissionIds: string[];
    pendingLimit?: number;
  },
): Promise<CommentViewerState> {
  const markerIds = pageMarkerIds(payload);
  if (markerIds.length === 0) {
    return { pendingComments: [], reactions: new Map() };
  }

  const pendingLimit = Math.min(Math.max(payload.pendingLimit ?? 200, 1), 200);
  const markers = bindIdList(markerIds, "?2");
  const pendingStatement = db
    .prepare(
      `WITH ${pendingCommentRows}, selected_comments AS MATERIALIZED (
       SELECT *
       FROM comment_rows
       WHERE user_id = ?1
         AND poi_id IN (${markers.members})
         AND kind = 'comment'
         AND review_status IN ('pending_openai', 'pending_audit')
         AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC
       LIMIT ?3
     )
     SELECT ${commentFields}, ${commentCounts}
     FROM selected_comments s
     LEFT JOIN users u ON u.id = s.user_id
     ORDER BY s.created_at DESC, s.id DESC`,
    )
    .bind(payload.userId, markers.value, pendingLimit);

  const submissionIds = [...new Set(payload.submissionIds)];
  // CASE gates the visibility lookup on the viewer joins. An unreacted
  // comment contributes no row, regardless of which snapshot is visible.
  const submissions = submissionIds.length ? bindIdList(submissionIds, "?3") : null;
  const reactionStatement = submissions
    ? db
        .prepare(
          `SELECT
       s.id,
       COALESCE(v.value, 0) AS viewer_vote,
       CASE WHEN f.user_id IS NULL THEN 0 ELSE 1 END AS viewer_flagged
     FROM ugc_submissions s INDEXED BY sqlite_autoindex_ugc_submissions_1
     LEFT JOIN ugc_submission_votes v ON v.submission_id = s.id AND v.user_id = ?1 AND v.active = 1
     LEFT JOIN ugc_submission_flags f ON f.submission_id = s.id AND f.user_id = ?1 AND f.active = 1
     WHERE s.poi_id IN (${markers.members})
       AND s.id IN (${submissions.members})
       AND s.kind = 'comment'
       AND CASE WHEN v.user_id IS NULL AND f.user_id IS NULL THEN 0
         ELSE EXISTS (SELECT 1 FROM v_ugc_submission_visibility visibility
           WHERE visibility.submission_id = s.id AND visibility.public_snapshot_id IS NOT NULL)
       END`,
        )
        .bind(payload.userId, markers.value, submissions.value)
    : null;

  const [pendingResult, reactionResult] = await db.batch<Record<string, unknown>>([
    pendingStatement,
    ...(reactionStatement ? [reactionStatement] : []),
  ]);
  const reactions = new Map<string, CommentViewerReaction>();
  (reactionResult?.results ?? []).forEach((row) => {
    const vote = Number(row.viewer_vote ?? 0);
    reactions.set(String(row.id), {
      viewerVote: vote === 1 || vote === -1 ? vote : 0,
      flagged: Boolean(row.viewer_flagged),
    });
  });

  return {
    pendingComments: (pendingResult.results ?? []).map((row) => userCommentFromRow(row)),
    reactions,
  };
}

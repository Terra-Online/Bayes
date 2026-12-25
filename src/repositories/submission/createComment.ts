import {
  serializeAttachments,
  type StoredAttachment,
} from "@/services/ugc/contract/commentAttachment";

export interface NewCommentSubmission {
  id: string;
  snapshotId: string;
  userId: string;
  clientRequestId?: string;
  markerId: string;
  poiHash: string;
  poiType: string;
  content: string;
  parentId?: string;
  attachments?: StoredAttachment[];
}

export interface CommentReceipt {
  id: string;
  snapshotId: string;
  markerId: string;
  parentId: string | null;
  depth: number;
  attachments: string | null;
  needsModeration: number;
}

export type CreateCommentResult =
  | { outcome: "created"; receipt: CommentReceipt }
  | { outcome: "parent_missing" | "parent_mismatch" | "parent_hidden" };

/** Replay the original acceptance, even when review or editing has since advanced. */
export function findAcceptedComment(
  db: D1Database,
  userId: string,
  lookup: { clientRequestId: string } | { submissionId: string },
) {
  const keyed = "clientRequestId" in lookup;
  return db
    .prepare(`SELECT s.id,s.poi_id AS markerId,s.parent_id AS parentId,s.comment_depth AS depth,
      r.id AS snapshotId,r.attachments,
      (s.deleted_at IS NULL AND s.revision=1 AND r.review_status='pending_openai'
        AND r.moderation_queued_at IS NULL) AS needsModeration
    FROM ugc_submissions s JOIN ugc_snapshots r ON r.submission_id=s.id AND r.revision=1
    WHERE s.kind='comment' AND s.user_id=?1 AND ${keyed ? "r.client_request_id" : "s.id"}=?2`)
    .bind(userId, keyed ? lookup.clientRequestId : lookup.submissionId)
    .first<CommentReceipt>();
}

/** Parent eligibility is evaluated by INSERT, in the same batch as the first version. */
export async function createPendingComment(
  db: D1Database,
  input: NewCommentSubmission,
): Promise<CreateCommentResult> {
  const createdAt = new Date().toISOString();
  const identity = input.parentId
    ? db
        .prepare(`INSERT INTO ugc_submissions
      (id,kind,poi_id,poi_hash,poi_type,user_id,parent_id,comment_depth,revision,created_at,updated_at)
      SELECT ?1,'comment',?2,?3,?4,?5,p.id,p.comment_depth+1,1,?6,?6
      FROM ugc_submissions p
      JOIN v_ugc_submission_visibility v ON v.submission_id=p.id
      WHERE p.id=?7 AND p.kind='comment' AND p.poi_id=?2 AND p.poi_hash=?3 AND p.poi_type=?4
        AND v.public_snapshot_id IS NOT NULL
      RETURNING parent_id,comment_depth`)
        .bind(
          input.id,
          input.markerId,
          input.poiHash,
          input.poiType,
          input.userId,
          createdAt,
          input.parentId,
        )
    : db
        .prepare(`INSERT INTO ugc_submissions
      (id,kind,poi_id,poi_hash,poi_type,user_id,revision,created_at,updated_at)
      VALUES (?1,'comment',?2,?3,?4,?5,1,?6,?6)
      RETURNING parent_id,comment_depth`)
        .bind(input.id, input.markerId, input.poiHash, input.poiType, input.userId, createdAt);
  const results = await db.batch<Record<string, unknown>>([
    identity,
    db
      .prepare(`INSERT INTO ugc_snapshots
      (id,submission_id,kind,revision,content,review_status,creator_user_id,created_at,
       attachments,client_request_id)
      SELECT ?1,id,'comment',1,?3,'pending_openai',?4,?5,?6,?7
      FROM ugc_submissions WHERE id=?2`)
      .bind(
        input.snapshotId,
        input.id,
        input.content,
        input.userId,
        createdAt,
        serializeAttachments(input.attachments ?? []),
        input.clientRequestId ?? null,
      ),
    ...(input.parentId
      ? [
          db
            .prepare(`SELECT poi_id,poi_hash,poi_type FROM ugc_submissions
      WHERE id=?1 AND kind='comment'`)
            .bind(input.parentId),
        ]
      : []),
  ]);
  const row = results[0].results[0];
  if (row) {
    return {
      outcome: "created",
      receipt: {
        id: input.id,
        snapshotId: input.snapshotId,
        markerId: input.markerId,
        parentId: row.parent_id as string | null,
        depth: Number(row.comment_depth),
        attachments: serializeAttachments(input.attachments ?? []),
        needsModeration: 1,
      },
    };
  }
  const parent = results[2]?.results[0];
  if (!parent) {
    return { outcome: "parent_missing" };
  }
  if (
    parent.poi_id !== input.markerId ||
    parent.poi_hash !== input.poiHash ||
    parent.poi_type !== input.poiType
  ) {
    return { outcome: "parent_mismatch" };
  }
  return { outcome: "parent_hidden" };
}

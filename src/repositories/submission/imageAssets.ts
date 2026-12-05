import { publicImageSelection, ownerImageSelection } from "./imageSelection";
import { mapSubmission } from "./mapper";
import type { SubmissionRecord } from "./types";

export async function getPublicSubmissionByFilePath(
  db: D1Database,
  filePath: string,
): Promise<SubmissionRecord | null> {
  // Narrow candidates with the snapshot file index, then verify the selected
  // public/frontier file. A retained historical reference alone grants no access.
  const row = await db
    .prepare(
      `SELECT *
       FROM ${publicImageSelection}
       WHERE file_path = ?1
         AND id IN (SELECT submission_id FROM ugc_snapshots WHERE file_path = ?1)
         AND kind = 'image'
       LIMIT 1`,
    )
    .bind(filePath)
    .first<Record<string, unknown>>();

  return row ? mapSubmission(row) : null;
}

export async function getImageSubmissionByFilePath(
  db: D1Database,
  filePath: string,
  viewer: { userId: string; includeAllOwners: boolean },
): Promise<SubmissionRecord | null> {
  // Multiple snapshots/owners can share a path. Filter access before LIMIT so
  // choosing a different index cannot turn an arbitrary owner's row into a 404.
  const row = await db
    .prepare(
      `SELECT *
       FROM ${ownerImageSelection}
       WHERE file_path = ?1
         AND id IN (SELECT submission_id FROM ugc_snapshots WHERE file_path = ?1)
         AND kind = 'image'
         AND (?2 = 1 OR user_id = ?3)
       LIMIT 1`,
    )
    .bind(filePath, viewer.includeAllOwners ? 1 : 0, viewer.userId)
    .first<Record<string, unknown>>();

  return row ? mapSubmission(row) : null;
}

export async function getCommentAttachment(
  db: D1Database,
  id: string,
  snapshotId: string,
  viewerId?: string,
) {
  // An admin editing someone else's text can preview only the matching public attachment.
  return db
    .prepare(`SELECT r.file_path AS filePath,r.mime_type AS mimeType
    FROM ugc_submissions s
    JOIN ugc_snapshots r ON r.submission_id=s.id AND r.id=?2
    JOIN v_ugc_submission_visibility v ON v.submission_id=s.id
    WHERE s.id=?1 AND s.kind='comment' AND s.deleted_at IS NULL AND r.attachment_spoiler IS NOT NULL
      AND (v.public_snapshot_id=r.id OR (
        v.frontier_snapshot_id=r.id AND r.review_status IN ('pending_openai','pending_audit')
        AND (s.user_id=?3 OR (
          r.creator_user_id=?3
          AND EXISTS (SELECT 1 FROM users WHERE id=?3 AND role IN ('a','r'))
          AND EXISTS (
            SELECT 1 FROM ugc_snapshots p
            WHERE p.id=v.public_snapshot_id AND p.file_path=r.file_path
              AND p.attachment_spoiler=r.attachment_spoiler
          )
        ))
      ))`)
    .bind(id, snapshotId, viewerId ?? null)
    .first<{ filePath: string; mimeType: string | null }>();
}

export async function hasSnapshotForFile(db: D1Database, filePath: string): Promise<boolean> {
  const snapshot = await db
    .prepare("SELECT id FROM ugc_snapshots WHERE file_path=?1 LIMIT 1")
    .bind(filePath)
    .first();
  return snapshot !== null;
}

export async function getPendingCommentAttachment(db: D1Database, id: string, snapshotId: string) {
  return db
    .prepare(`SELECT r.file_path AS filePath,r.mime_type AS mimeType
    FROM ugc_submissions s
    JOIN ugc_snapshots r ON r.submission_id=s.id AND r.revision=s.revision
    WHERE s.id=?1 AND r.id=?2 AND s.kind='comment' AND s.deleted_at IS NULL
      AND r.review_status IN ('pending_openai','pending_audit') AND r.attachment_spoiler IS NOT NULL`)
    .bind(id, snapshotId)
    .first<{ filePath: string; mimeType: string | null }>();
}

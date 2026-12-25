import type { StoredAttachment } from "@/services/ugc/contract/commentAttachment";

import { appendVersion } from "./appendVersion";

export function getCommentEditState(db: D1Database, id: string) {
  return db
    .prepare(`SELECT user_id AS userId, frontier_snapshot_id AS snapshotId,
      lifecycle_allows_edit AS editable,(SELECT attachments FROM ugc_snapshots WHERE id=frontier_snapshot_id) AS attachments FROM v_ugc_submission_visibility
      WHERE submission_id=?1 AND kind='comment'`)
    .bind(id)
    .first<{ userId: string; snapshotId: string; editable: number; attachments: string | null }>();
}

export async function appendCommentVersion(
  db: D1Database,
  input: {
    submissionId: string;
    parentSnapshotId: string;
    snapshotId: string;
    actorId: string;
    content: string;
    attachments?: StoredAttachment[];
    clientRequestId?: string;
  },
) {
  const { content, ...version } = input;
  const result = await appendVersion(db, {
    ...version,
    mode: "owner_edit",
    change: { type: "text", content },
  });
  if (result.outcome === "appended" || result.outcome === "unchanged") {
    return { outcome: result.outcome, submission: result.submission };
  }
  return result;
}

export function acceptedEdit(
  db: D1Database,
  id: string,
  actorId: string,
  key: string,
  parent: string,
) {
  return db
    .prepare(`SELECT s.id,s.poi_id AS markerId,s.parent_id AS parentId,s.comment_depth AS depth,
 r.id AS snapshotId,r.attachments FROM ugc_snapshots r JOIN ugc_submissions s ON s.id=r.submission_id
 WHERE r.submission_id=?1 AND r.creator_user_id=?2 AND r.client_request_id=?3 AND r.baseline_snapshot_id=?4 AND s.kind='comment'`)
    .bind(id, actorId, key, parent)
    .first<{
      id: string;
      markerId: string;
      parentId: string | null;
      depth: number;
      snapshotId: string;
      attachments: string | null;
    }>();
}

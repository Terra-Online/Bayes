import type { AttachmentChange } from "@/services/ugc/contract/commentAttachment";

import { appendVersion } from "./appendVersion";

export function getCommentEditState(db: D1Database, id: string) {
  return db
    .prepare(`SELECT user_id AS userId, frontier_snapshot_id AS snapshotId,
      lifecycle_allows_edit AS editable FROM v_ugc_submission_visibility
      WHERE submission_id=?1 AND kind='comment'`)
    .bind(id)
    .first<{ userId: string; snapshotId: string; editable: number }>();
}

export async function appendCommentVersion(
  db: D1Database,
  input: {
    submissionId: string;
    parentSnapshotId: string;
    snapshotId: string;
    actorId: string;
    content: string;
    attachment?: AttachmentChange;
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

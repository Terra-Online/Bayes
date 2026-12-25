import { formatPublicUid } from "@/repositories/users";
import { readAttachments, type StoredAttachment } from "@/services/ugc/contract/commentAttachment";
import type { UgcEventReference } from "@/services/ugc/contract/events";

import type { SnapshotReviewStatus } from "./types";
import type { SubmissionRecord } from "./types";

/** An immutable content version with its recorded review status. */
export type ReviewTarget = Pick<
  SubmissionRecord,
  | "id"
  | "snapshotId"
  | "kind"
  | "markerId"
  | "poiHash"
  | "poiType"
  | "userId"
  | "content"
  | "filePath"
  | "mimeType"
  | "sizeBytes"
  | "parentId"
  | "commentDepth"
  | "createdAt"
  | "updatedAt"
  | "submitter"
> & {
  reviewStatus: SnapshotReviewStatus;
  hasEarlierApproval: boolean;
  attachments?: StoredAttachment[];
  creationSource: "user" | "admin";
  reviewVersion: number;
};

export type ReviewCommand = {
  target: ReviewTarget;
  expectedReviewStatus: SnapshotReviewStatus;
  /** Fresh service-generated identity for this attempt, never a client operation ID. */
  auditId: string;
  note?: string;
} & (
  | { source: "ai"; decision: "approved" | "pending_audit" }
  | { source: "admin"; adminUserId: string; decision: "approved" | "rejected" | "pending_audit" }
);

export type ReviewResult =
  | { outcome: "ignored" }
  | {
      outcome: "committed";
      target: ReviewTarget;
      reviewStatus: ReviewCommand["decision"];
      firstApproval: boolean;
      event: UgcEventReference;
    };

export async function getReviewTarget(
  db: D1Database,
  submissionId: string,
  snapshotId?: string,
): Promise<ReviewTarget | null> {
  const row = await db
    .prepare(`SELECT
    s.id, s.kind, s.poi_id AS markerId, s.poi_hash AS poiHash, s.poi_type AS poiType,
    s.user_id AS userId, s.parent_id AS parentId, s.comment_depth AS commentDepth,
    s.created_at AS createdAt, s.updated_at AS updatedAt,
    f.id AS snapshotId, f.content, f.mime_type AS mimeType,
    CASE WHEN s.kind='image' THEN f.file_path END AS filePath,f.attachments AS manifest,
    f.size_bytes AS sizeBytes, f.review_status AS reviewStatus,
    f.creation_source AS creationSource,f.review_version AS reviewVersion,
    EXISTS (SELECT 1 FROM ugc_snapshots earlier WHERE earlier.submission_id=s.id
      AND earlier.revision<f.revision AND earlier.review_status='approved') AS hasEarlierApproval,
    u.id AS uid, u.uid_number AS uidNumber, u.uid_suffix AS uidSuffix,
    u.role, u.karma, u.nickname, u.avt AS avatar
    FROM ugc_submissions s JOIN ugc_snapshots f
      ON f.submission_id=s.id AND f.revision=s.revision
    LEFT JOIN users u ON u.id=s.user_id
    WHERE s.id=?1 AND (?2 IS NULL OR f.id=?2)
      AND s.deleted_at IS NULL`)
    .bind(submissionId, snapshotId ?? null)
    .first<
      Omit<ReviewTarget, "submitter"> & {
        manifest: string | null;
        uid: string | null;
        uidNumber: number | null;
        uidSuffix: string | null;
        role: string | null;
        karma: number | null;
        nickname: string | null;
        avatar: number | null;
      }
    >();
  if (!row) {
    return null;
  }
  const { uid, uidNumber, uidSuffix, role, karma, nickname, avatar, manifest, ...target } = row;
  return {
    ...target,
    ...(manifest ? { attachments: readAttachments(manifest) } : {}),
    hasEarlierApproval: Boolean(target.hasEarlierApproval),
    submitter: uid
      ? {
          uid,
          uidNumber,
          publicUid: uidNumber !== null && uidSuffix ? formatPublicUid(uidNumber, uidSuffix) : null,
          role,
          karma,
          nickname,
          avatar,
        }
      : null,
  };
}

/** Automatic work never calls AI for a terminal or manually taken-over version. */
export async function getAutomaticReviewTarget(
  db: D1Database,
  submissionId: string,
  snapshotId?: string,
): Promise<ReviewTarget | null> {
  const target = await getReviewTarget(db, submissionId, snapshotId);
  return target?.reviewStatus === "pending_openai" ? target : null;
}

/** The fresh conditional audit INSERT is the sole success receipt for this batch.
 * The UNION collision branch deliberately raises a PK error even if eligibility
 * was lost: an old receipt must never authorize this attempt's following writes.
 */
export async function reviewSnapshot(
  db: D1Database,
  command: ReviewCommand,
): Promise<ReviewResult> {
  const { target, auditId, expectedReviewStatus, decision, source } = command;
  const now = new Date().toISOString();
  const receipt = `EXISTS (SELECT 1 FROM ugc_snapshots_review_audit WHERE id=?1)`;
  const statements = [
    db
      .prepare(`INSERT INTO ugc_snapshots_review_audit
      (id,snapshot_id,from_status,to_status,source,admin_user_id,note,created_at,first_publication)
      SELECT ?1,f.id,f.review_status,?5,?6,?7,?8,?9,(?5='approved' AND s.has_been_published=0 AND NOT EXISTS (
        SELECT 1 FROM ugc_snapshots published
        WHERE published.submission_id=s.id AND published.review_status='approved'))
      FROM ugc_submissions s JOIN ugc_snapshots f
        ON f.submission_id=s.id AND f.revision=s.revision
      WHERE s.id=?2 AND f.id=?3 AND f.review_status=?4 AND f.review_version=?10
        AND s.deleted_at IS NULL
        AND ((?6='ai' AND ?7 IS NULL AND ?4='pending_openai' AND ?5 IN ('approved','pending_audit'))
          OR (?6='admin' AND EXISTS (SELECT 1 FROM users WHERE id=?7 AND role IN ('p','a','r'))
            AND ((?4='pending_openai' AND ?5 IN ('approved','rejected','pending_audit'))
              OR (?4='pending_audit' AND ?5 IN ('approved','rejected')))))
      UNION ALL
      SELECT id,snapshot_id,from_status,to_status,source,admin_user_id,note,created_at,first_publication
      FROM ugc_snapshots_review_audit WHERE id=?1
      RETURNING first_publication`)
      .bind(
        auditId,
        target.id,
        target.snapshotId,
        expectedReviewStatus,
        decision,
        source,
        source === "admin" ? command.adminUserId : null,
        command.note ?? null,
        now,
        target.reviewVersion,
      ),
    db
      .prepare(`UPDATE ugc_snapshots SET review_status=?3,review_version=review_version+1
      WHERE id=?2 AND ${receipt}`)
      .bind(auditId, target.snapshotId, decision),
  ];
  // Preserve normal-review quality facts independently of later admin corrections.
  if (target.creationSource === "user" && decision !== "pending_audit") {
    statements.push(
      db
        .prepare(`UPDATE ugc_submissions SET karma_review_status=?2
      WHERE id=?3 AND kind='image' AND ${receipt}
        AND (?2='approved' OR karma_review_status<>'approved')`)
        .bind(auditId, decision, target.id),
    );
  }
  statements.push(
    db
      .prepare(`UPDATE ugc_submissions SET has_been_published=1
    WHERE id=?2 AND ?3='approved' AND ${receipt}`)
      .bind(auditId, target.id, decision),
  );
  const [audit] = await db.batch<{ first_publication: number }>(statements);
  const publication = audit.results[0];
  return publication
    ? {
        outcome: "committed",
        target,
        reviewStatus: decision,
        firstApproval: Boolean(publication.first_publication),
        event: { source: "review", eventId: auditId },
      }
    : { outcome: "ignored" };
}

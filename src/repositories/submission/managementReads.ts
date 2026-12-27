import type { CommentAttachment } from "@/services/ugc/contract/commentAttachment";

import type { SnapshotReviewStatus } from "./types";
import type { SubmissionKind, SubmissionStatus, SubmissionSubmitter } from "./types";

export interface ManagementSnapshot {
  snapshotId: string;
  revision: number;
  reviewVersion: number;
  content: string | null;
  filePath: string | null;
  attachments: CommentAttachment[];
  mimeType: string | null;
  sizeBytes: number | null;
  reviewStatus: SnapshotReviewStatus;
  createdAt: string;
}
export interface ManagementSubmission {
  id: string;
  kind: SubmissionKind;
  markerId: string;
  poiHash: string;
  poiType: string;
  userId: string;
  parentId: string | null;
  commentDepth: number;
  createdAt: string;
  updatedAt: string;
  frontier: ManagementSnapshot;
  publicSnapshot: ManagementSnapshot | null;
  flagCount: number;
  deletedAt: string | null;
  deletedBy: string | null;
  lifecycleVersion: number;
  authorDeletedAt: string | null;
  adminDeletedAt: string | null;
  adminDeletedBy: string | null;
  /** Derived archive/filter vocabulary; frontier.reviewStatus is the actual review fact. */
  status: SubmissionStatus;
  submitter: SubmissionSubmitter | null;
  latestReviewAudit: {
    id: string;
    snapshotId: string;
    fromStatus: SnapshotReviewStatus;
    toStatus: SnapshotReviewStatus;
    source: "ai" | "admin";
    adminUserId: string | null;
    note: string | null;
    createdAt: string;
  } | null;
}
export interface ManagementFilters {
  submissionId?: string;
  statuses?: SubmissionStatus[];
  mode?: "all" | "reports";
  createdFrom?: string;
  createdTo?: string;
  limit?: number;
  offset?: number;
  reviewStatus?: SnapshotReviewStatus;
  deleted?: boolean;
  deletedBy?: string;
  authorId?: string;
  kind?: SubmissionKind;
}
export interface ManagementPage {
  items: ManagementSubmission[];
  limit: number;
  offset: number;
  nextOffset: number | null;
  stats: {
    total: number;
    byKind: { kind: SubmissionKind; count: number }[];
    byType: { type: string; count: number }[];
    byStatus: { status: SubmissionStatus; count: number }[];
    byReviewStatus: { reviewStatus: SnapshotReviewStatus; count: number }[];
  };
}
interface ManagementCount {
  kind: SubmissionKind;
  poiType: string;
  status: SubmissionStatus;
  reviewStatus: SnapshotReviewStatus;
  count: number;
}
const snapshot = (
  alias: string,
) => `json_object('snapshotId',${alias}.id,'revision',${alias}.revision,
  'content',${alias}.content,'filePath',${alias}.file_path,'mimeType',${alias}.mime_type,
  'attachments',json((SELECT json_group_array(json_object('id',a.value->>'id',
    'spoiler',json(a.value->'spoiler'),'sourceSizeBytes',a.value->>'sourceSizeBytes'))
    FROM json_each(${alias}.attachments) a)),
  'sizeBytes',${alias}.size_bytes,'reviewStatus',${alias}.review_status,'reviewVersion',${alias}.review_version,'createdAt',${alias}.created_at)`;
// Keep eligibility, order, and counts independent of the expensive detail projection.
const candidates = `candidates AS (SELECT
  s.id,s.kind,s.poi_type AS poiType,s.user_id AS userId,s.created_at AS createdAt,
  s.deleted_at AS deletedAt,s.deleted_by AS deletedBy,f.review_status AS reviewStatus,
  CASE WHEN s.deleted_at IS NOT NULL
    OR f.review_status IN ('rejected','unknown') THEN 'stale'
    WHEN f.review_status IN ('pending_openai','pending_audit') THEN f.review_status
    WHEN EXISTS (SELECT 1 FROM ugc_submission_flags g WHERE g.submission_id=s.id AND g.active=1)
    THEN 'flagged' ELSE 'active' END AS status
  FROM ugc_submissions s
  JOIN ugc_snapshots f ON f.submission_id=s.id AND f.revision=s.revision)`;
// The page drives detail lookups; the visibility view still selects coherent snapshots.
const details = `management AS (SELECT
  s.id,s.kind,s.poi_id AS markerId,s.poi_hash AS poiHash,s.poi_type AS poiType,
  s.user_id AS userId,s.parent_id AS parentId,s.comment_depth AS commentDepth,
  s.created_at AS createdAt,s.updated_at AS updatedAt,
  f.review_status AS reviewStatus,
  ${snapshot("f")} AS frontier,
  CASE WHEN p.id IS NULL THEN NULL ELSE ${snapshot("p")} END AS publicSnapshot,
  (SELECT COUNT(*) FROM ugc_submission_flags g WHERE g.submission_id=s.id AND g.active=1) AS flagCount,
  s.deleted_at AS deletedAt,s.deleted_by AS deletedBy,s.lifecycle_version AS lifecycleVersion,
  CASE WHEN s.deleted_by=s.user_id THEN s.deleted_at END AS authorDeletedAt,
  CASE WHEN s.deleted_by IS NOT s.user_id THEN s.deleted_at END AS adminDeletedAt,
  CASE WHEN s.deleted_by IS NOT s.user_id THEN s.deleted_by END AS adminDeletedBy,
  page.status,
  CASE WHEN u.id IS NULL THEN NULL ELSE json_object('uid',u.id,'uidNumber',u.uid_number,
    'publicUid',CASE WHEN u.uid_number IS NOT NULL AND u.uid_suffix IS NOT NULL THEN CAST(u.uid_number AS TEXT)||u.uid_suffix ELSE NULL END,
    'role',u.role,'karma',u.karma,'nickname',u.nickname,'avatar',u.avt) END AS submitter,
  (SELECT json_object('id',a.id,'snapshotId',a.snapshot_id,'fromStatus',a.from_status,
    'toStatus',a.to_status,'source',a.source,'adminUserId',a.admin_user_id,'note',a.note,'createdAt',a.created_at)
    FROM ugc_snapshots_review_audit a WHERE a.snapshot_id=f.id ORDER BY a.rowid DESC LIMIT 1) AS latestReviewAudit
  FROM page CROSS JOIN ugc_submissions s ON s.id=page.id
  JOIN v_ugc_submission_visibility v ON v.submission_id=s.id
  JOIN ugc_snapshots f ON f.id=v.frontier_snapshot_id AND f.submission_id=s.id
  LEFT JOIN ugc_snapshots p ON p.id=v.public_snapshot_id AND p.submission_id=s.id
  LEFT JOIN users u ON u.id=s.user_id)`;

type Row = Omit<
  ManagementSubmission,
  "frontier" | "publicSnapshot" | "submitter" | "latestReviewAudit"
> & {
  frontier: string;
  publicSnapshot: string | null;
  submitter: string | null;
  latestReviewAudit: string | null;
};
/** Direct lookup ignores queue filters/pagination. Report browsing deliberately
 * ignores queue statuses/dates, allowing older hidden reports to be discovered.
 * Offset pages are bounded and deterministic for an unchanged dataset.
 */
export async function listManagementSubmissions(
  db: D1Database,
  input: ManagementFilters,
): Promise<ManagementPage> {
  const clauses: string[] = [];
  const bindings: (string | number)[] = [];
  const add = (clause: string, value: string) => {
    bindings.push(value);
    clauses.push(`${clause} ?${bindings.length}`);
  };
  if (input.submissionId) {
    add("id =", input.submissionId);
  } else if (input.mode === "reports") {
    // Drive the report queue from the much smaller set of reported IDs.
    // IN also keeps a submission with several reporters on one page row.
    clauses.push("id IN (SELECT submission_id FROM ugc_submission_flags WHERE active=1)");
  } else {
    if (input.reviewStatus) {
      add("reviewStatus =", input.reviewStatus);
    }
    if (input.deleted !== undefined) {
      clauses.push(input.deleted ? "deletedAt IS NOT NULL" : "deletedAt IS NULL");
    }
    if (input.deletedBy) {
      add("deletedBy =", input.deletedBy);
    }
    if (input.authorId) {
      add("userId =", input.authorId);
    }
    if (input.kind) {
      add("kind =", input.kind);
    }
    if (input.statuses?.length) {
      const params = input.statuses.map((status) => {
        bindings.push(status);
        return `?${bindings.length}`;
      });
      // For live pending revisions, the derived status is exactly reviewStatus.
      // Let SQLite use the snapshot queue index before evaluating the page.
      if (
        input.statuses.every((status) => status === "pending_openai" || status === "pending_audit")
      ) {
        clauses.push(`deletedAt IS NULL AND reviewStatus IN (${params.join(",")})`);
      } else {
        clauses.push(`status IN (${params.join(",")})`);
      }
    }
    if (input.createdFrom) {
      bindings.push(input.createdFrom);
      clauses.push(`julianday(createdAt) >= julianday(?${bindings.length})`);
    }
    if (input.createdTo) {
      bindings.push(input.createdTo);
      clauses.push(`julianday(createdAt) <= julianday(?${bindings.length})`);
    }
  }
  const where = clauses.length ? clauses.join(" AND ") : "1=1";
  const limit = input.submissionId ? 1 : Math.min(Math.max(input.limit ?? 1000, 1), 10000);
  const offset = input.submissionId ? 0 : Math.max(input.offset ?? 0, 0);
  const order =
    input.mode === "reports"
      ? "createdAt ASC,id ASC"
      : `
    CASE status WHEN 'pending_openai' THEN 0 WHEN 'pending_audit' THEN 0
      WHEN 'flagged' THEN 1 WHEN 'active' THEN 3 ELSE 1 END,createdAt ASC,id ASC`;
  const result = await db.batch([
    db
      .prepare(`WITH ${candidates}, page AS MATERIALIZED (
      SELECT id,status FROM candidates WHERE ${where}
      ORDER BY ${order} LIMIT ?${bindings.length + 1} OFFSET ?${bindings.length + 2}),
      ${details}
      SELECT id,kind,markerId,poiHash,poiType,userId,parentId,commentDepth,createdAt,updatedAt,
      frontier,publicSnapshot,flagCount,deletedAt,deletedBy,lifecycleVersion,authorDeletedAt,adminDeletedAt,adminDeletedBy,
      status,submitter,latestReviewAudit FROM management ORDER BY ${order}`)
      .bind(...bindings, limit, offset),
    db
      .prepare(`WITH ${candidates} SELECT kind,poiType,status,reviewStatus,COUNT(*) AS count
      FROM candidates WHERE ${where} GROUP BY kind,poiType,status,reviewStatus`)
      .bind(...bindings),
  ]);
  const items = (result[0].results as unknown as Row[]).map((row) => ({
    ...row,
    frontier: JSON.parse(row.frontier) as ManagementSnapshot,
    publicSnapshot: row.publicSnapshot
      ? (JSON.parse(row.publicSnapshot) as ManagementSnapshot)
      : null,
    submitter: row.submitter ? (JSON.parse(row.submitter) as SubmissionSubmitter) : null,
    latestReviewAudit: row.latestReviewAudit
      ? (JSON.parse(row.latestReviewAudit) as ManagementSubmission["latestReviewAudit"])
      : null,
  }));
  const counts = result[1].results as unknown as ManagementCount[];
  const aggregate = <K extends "kind" | "poiType" | "status" | "reviewStatus">(key: K) => {
    const groups = new Map<ManagementCount[K], number>();
    for (const row of counts) {
      groups.set(row[key], (groups.get(row[key]) ?? 0) + row.count);
    }
    return [...groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([value, count]) => ({ value, count }));
  };
  const total = counts.reduce((sum, row) => sum + row.count, 0);
  return {
    items,
    limit,
    offset,
    nextOffset: offset + items.length < total ? offset + items.length : null,
    stats: {
      total,
      byKind: aggregate("kind").map(({ value, count }) => ({ kind: value, count })),
      byType: aggregate("poiType")
        .map(({ value, count }) => ({ type: value, count }))
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)),
      byStatus: aggregate("status").map(({ value, count }) => ({ status: value, count })),
      byReviewStatus: aggregate("reviewStatus").map(({ value, count }) => ({
        reviewStatus: value,
        count,
      })),
    },
  };
}

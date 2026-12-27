import { formatPublicUid } from "@/repositories/users";
import { publicAttachments } from "@/services/ugc/contract/commentAttachment";

import type {
  PublicSubmissionComment,
  PublicCommentNode,
  PublicSubmissionImage,
  SubmissionKind,
  SubmissionRecord,
  SubmissionStatus,
  UserSubmissionComment,
  ViewerVoteValue,
} from "./types";

export function toCount(value: unknown): number {
  const count = Number(value ?? 0);
  return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
}

export function imageStatusListSql(statuses: SubmissionStatus[]): string {
  return statuses.map((status) => `'${status}'`).join(", ");
}

export function mapKind(value: unknown): SubmissionKind {
  return value === "comment" ? "comment" : "image";
}

export function mapStatus(value: unknown): SubmissionStatus {
  if (
    value === "pending_openai" ||
    value === "pending_audit" ||
    value === "active" ||
    value === "flagged" ||
    value === "stale"
  ) {
    return value;
  }
  return "pending_openai";
}

export function mapSubmission(row: Record<string, unknown>): SubmissionRecord {
  const uidNumber =
    row.user_uid_number === null || row.user_uid_number === undefined
      ? null
      : Number(row.user_uid_number);
  const uidSuffix =
    row.user_uid_suffix === null || row.user_uid_suffix === undefined
      ? null
      : String(row.user_uid_suffix);
  const submitterUid =
    row.submitter_uid === null || row.submitter_uid === undefined
      ? null
      : String(row.submitter_uid);
  const avatar = row.user_avt === null || row.user_avt === undefined ? null : Number(row.user_avt);

  return {
    id: String(row.id),
    kind: mapKind(row.kind),
    markerId: String(row.poi_id),
    poiHash: String(row.poi_hash),
    poiType: String(row.poi_type),
    snapshotId: String(row.snapshot_id),
    userId: String(row.user_id),
    content: row.content === null ? null : String(row.content ?? ""),
    filePath: row.file_path === null || row.file_path === undefined ? null : String(row.file_path),
    status: mapStatus(row.status),
    flagCount: toCount(row.flag_count),
    mimeType: row.mime_type === null || row.mime_type === undefined ? null : String(row.mime_type),
    sizeBytes:
      row.size_bytes === null || row.size_bytes === undefined ? null : Number(row.size_bytes),
    parentId: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
    commentDepth: toCount(row.comment_depth),
    submitter: submitterUid
      ? {
          uid: submitterUid,
          uidNumber: uidNumber !== null && Number.isFinite(uidNumber) ? uidNumber : null,
          publicUid:
            uidNumber !== null && Number.isFinite(uidNumber) && uidSuffix
              ? formatPublicUid(uidNumber, uidSuffix)
              : null,
          role:
            row.user_role === null || row.user_role === undefined ? null : String(row.user_role),
          karma:
            row.user_karma === null || row.user_karma === undefined ? null : Number(row.user_karma),
          nickname:
            row.user_nickname === null || row.user_nickname === undefined
              ? null
              : String(row.user_nickname),
          avatar: avatar !== null && Number.isFinite(avatar) ? avatar : null,
        }
      : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapVoteValue(value: unknown): ViewerVoteValue {
  const numeric = Number(value ?? 0);
  if (numeric === 1) {
    return 1;
  }
  if (numeric === -1) {
    return -1;
  }
  return 0;
}

// Both gallery projections need the same public author and counts, without
// the moderation, attachment, thread or account fields of a SubmissionRecord.
export function mapCountedImage(row: Record<string, unknown>) {
  const flagCount = toCount(row.flag_count);
  const status = mapStatus(row.status);
  const uid = row.user_uid_number == null ? NaN : Number(row.user_uid_number);
  const suffix = String(row.user_uid_suffix ?? "");
  const nickname = String(row.user_nickname ?? "");
  return {
    id: String(row.id),
    markerId: String(row.poi_id),
    snapshotId: String(row.snapshot_id),
    filePath: String(row.file_path ?? ""),
    content: row.content === null ? null : String(row.content ?? ""),
    author:
      String(row.submitter_uid ?? "") && Number.isFinite(uid) && suffix && nickname
        ? { nickname, publicUid: formatPublicUid(uid, suffix) }
        : null,
    status: status === "active" && flagCount > 0 ? ("flagged" as const) : status,
    flagCount,
    createdAt: String(row.created_at),
  };
}

export function publicImageFromRow(
  row: Record<string, unknown>,
  assetBaseUrl: string,
  viewerUserId?: string,
): PublicSubmissionImage {
  const submission = mapCountedImage(row);
  const filePath = submission.filePath ?? "";
  return {
    id: submission.id,
    markerId: submission.markerId,
    snapshotId: submission.snapshotId,
    url: `${assetBaseUrl}/${filePath}`,
    content: submission.content,
    author: submission.author,
    status: submission.status,
    upvoteCount: toCount(row.upvote_count),
    flagCount: submission.flagCount,
    upvoted: viewerUserId ? Boolean(row.viewer_upvoted) : undefined,
    flagged: viewerUserId ? Boolean(row.viewer_flagged) : undefined,
    createdAt: submission.createdAt,
  };
}

function commentStatusFromRow(row: Record<string, unknown>): SubmissionStatus {
  if (
    row.deleted_at != null ||
    row.review_status === "unknown" ||
    row.review_status === "rejected"
  ) {
    return "stale";
  }
  if (row.review_status === "approved") {
    return toCount(row.flag_count) > 0 ? "flagged" : "active";
  }
  return mapStatus(row.review_status);
}

/** Hidden rows expose structure only, never content or author metadata. */
export function publicCommentNodeFromRow(
  row: Record<string, unknown>,
  viewerUserId?: string,
): PublicCommentNode {
  if (row.snapshot_id == null) {
    return {
      type: "placeholder",
      id: String(row.id),
      markerId: String(row.poi_id),
      parentId: row.parent_id == null ? null : String(row.parent_id),
      depth: toCount(row.comment_depth),
      replyCount: toCount(row.reply_count),
      replies: [],
    };
  }
  return publicCommentFromRow(row, viewerUserId);
}

export function publicCommentFromRow(
  row: Record<string, unknown>,
  viewerUserId?: string,
): PublicSubmissionComment {
  const submission = mapSubmission(row);
  return {
    type: "comment",
    id: submission.id,
    snapshotId: submission.snapshotId,
    markerId: submission.markerId,
    poiHash: submission.poiHash,
    poiType: submission.poiType,
    parentId: submission.parentId,
    depth: submission.commentDepth,
    content: submission.content ?? "",
    ...(typeof row.attachments === "string"
      ? { attachments: publicAttachments(row.attachments) }
      : {}),
    author:
      submission.submitter?.publicUid && submission.submitter.nickname
        ? {
            nickname: submission.submitter.nickname,
            publicUid: submission.submitter.publicUid,
            ...(submission.submitter.role === "p" || submission.submitter.role === "a"
              ? { role: submission.submitter.role }
              : {}),
            ...(submission.submitter.avatar !== null
              ? { avatar: submission.submitter.avatar }
              : {}),
            ...(submission.submitter.karma !== null && Number.isFinite(submission.submitter.karma)
              ? { karma: submission.submitter.karma }
              : {}),
          }
        : null,
    status: commentStatusFromRow(row),
    score: Number(row.score ?? 0) || 0,
    viewerVote: viewerUserId ? mapVoteValue(row.viewer_vote) : undefined,
    flagged: viewerUserId ? Boolean(row.viewer_flagged) : undefined,
    replyCount: toCount(row.reply_count),
    replies: [],
    createdAt: submission.createdAt,
  };
}

export function userCommentFromRow(row: Record<string, unknown>): UserSubmissionComment {
  const comment = publicCommentFromRow(row);
  return {
    ...comment,
    flagCount: toCount(row.flag_count),
    replies: undefined,
    replyCount: undefined,
  };
}

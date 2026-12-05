import { nanoid } from "nanoid";

import { ApiError } from "@/lib/errors";
import { getDuplicateImageMarkerSummary } from "@/repositories/submission-duplicates";
import {
  createPendingComment,
  markCommentModerationQueued,
} from "@/repositories/submission/createComment";
import {
  createPendingImage,
  markImageModerationQueued,
} from "@/repositories/submission/createImage";
import type { CommentAttachment, StoredImage } from "@/services/ugc/contract/commentAttachment";
import { UGC_PUBLIC_IMAGE_CACHE_CONTROL } from "@/services/ugc/contract/imageDelivery";
import type { ImageReadScope } from "@/services/ugc/contract/imageScope";
import type { AuthUser, Bindings } from "@/types/app";

import {
  discardCommentAttachment,
  discardUnreferencedCommentAttachment,
} from "./commentAttachment";
import { buildUploadObjectKey } from "./imagePreparation";
import { prepareImage } from "./prepareImage";

// Submission input normalization for poiType/poiHash. The normalized values are
// stored in D1, matched against reply parents, and used in image object keys.
function normalizePoiField(value: string): string {
  return (
    value
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 96) || "unknown"
  );
}

interface SubmitCommentInput {
  actor: AuthUser;
  markerId: string;
  poiHash: string;
  poiType: string;
  content: string;
  parentId?: string;
  attachment?: CommentAttachment & StoredImage;
}

export async function submitComment(bindings: Bindings, input: SubmitCommentInput) {
  const submissionId = nanoid(18);
  const snapshotId = nanoid(12);
  const poiType = normalizePoiField(input.poiType);
  const poiHash = normalizePoiField(input.poiHash);
  const created = await createPendingComment(bindings.DB, {
    id: submissionId,
    snapshotId,
    userId: input.actor.uid,
    markerId: input.markerId,
    poiHash,
    poiType,
    content: input.content.trim(),
    parentId: input.parentId,
    attachment: input.attachment,
  }).catch(async (error: unknown) => {
    await discardUnreferencedCommentAttachment(bindings, input.attachment?.filePath);
    throw error;
  });
  if (created.outcome !== "created" && input.attachment) {
    await discardCommentAttachment(bindings, input.attachment.filePath);
  }
  if (created.outcome === "parent_missing") {
    throw new ApiError(404, "PARENT_COMMENT_NOT_FOUND", "Parent comment was not found.");
  }
  if (created.outcome === "parent_mismatch") {
    throw new ApiError(
      409,
      "PARENT_COMMENT_MISMATCH",
      "Parent comment belongs to a different POI.",
    );
  }
  if (created.outcome !== "created") {
    throw new ApiError(
      409,
      "PARENT_COMMENT_NOT_VISIBLE",
      "Replies can only target visible comments.",
    );
  }
  const queuedAt = new Date().toISOString();
  const queued = await bindings.OEM_MODERATION_Q.send({
    type: "moderation",
    submissionId: created.id,
    snapshotId: created.snapshotId,
    source: "upload",
    queuedAt,
  })
    .then(() => true)
    .catch((error: unknown) => {
      // The snapshot already exists. Backfill can enqueue it without a duplicate upload.
      if (!input.attachment) {
        throw error;
      }
      console.warn("comment attachment moderation enqueue failed", created.id, error);
      return false;
    });
  if (queued) {
    await markCommentModerationQueued(bindings.DB, {
      submissionId: created.id,
      snapshotId: created.snapshotId,
      queuedAt,
    }).catch((error) => {
      console.warn("moderation queued marker update failed", {
        submissionId: created.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  return {
    submission: {
      id: submissionId,
      markerId: input.markerId,
      parentId: created.parentId,
      depth: created.depth,
      status: "pending_openai" as const,
      snapshotId,
      ...(input.attachment ? { attachment: { spoiler: input.attachment.spoiler } } : {}),
    },
  };
}
interface SubmitImageInput {
  actor: AuthUser;
  file: File;
  markerId: string;
  poiHash: string;
  poiType: string;
  content?: string;
  uploadPrefix: string;
  scope: ImageReadScope;
  signal: AbortSignal;
  requestId?: string;
}

export async function submitImage(bindings: Bindings, input: SubmitImageInput) {
  const preparedImage = await prepareImage(bindings, input.file, input.signal, input.requestId);
  const submissionId = nanoid(18);
  const snapshotId = nanoid(12);
  const poiType = normalizePoiField(input.poiType);
  const poiHash = normalizePoiField(input.poiHash);
  const objectKey = buildUploadObjectKey({
    poiType,
    poiHash,
    snapshotId,
    mimeType: preparedImage.mimeType,
    prefix: input.uploadPrefix,
  });

  input.signal.throwIfAborted();
  // Preserve the existing storage -> database -> queue order. Later failures do
  // not roll back earlier writes; this extraction does not add compensation.
  await bindings.UGC_BUCKET.put(objectKey, preparedImage.body, {
    httpMetadata: {
      contentType: preparedImage.mimeType,
      cacheControl: UGC_PUBLIC_IMAGE_CACHE_CONTROL,
    },
    customMetadata: {
      sourceMimeType: preparedImage.sourceMimeType,
      convertedToWebp: preparedImage.converted ? "true" : "false",
    },
  });

  await createPendingImage(bindings.DB, {
    id: submissionId,
    markerId: input.markerId,
    poiHash,
    poiType,
    snapshotId,
    userId: input.actor.uid,
    content: input.content,
    filePath: objectKey,
    mimeType: preparedImage.mimeType,
    sizeBytes: preparedImage.sizeBytes,
  });
  const queuedAt = new Date().toISOString();
  await bindings.OEM_MODERATION_Q.send({
    type: "moderation",
    submissionId,
    snapshotId,
    source: "upload",
    queuedAt,
  });
  await markImageModerationQueued(bindings.DB, { submissionId, snapshotId, queuedAt }).catch(
    (error) => {
      console.warn("moderation queued marker update failed", {
        submissionId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
  const duplicatePoi = await getDuplicateImageMarkerSummary(bindings.DB, {
    markerId: input.markerId,
    pathPrefix: input.scope.pathPrefix,
    excludePathPrefix: input.scope.excludePathPrefix,
  });

  return {
    submission: {
      id: submissionId,
      markerId: input.markerId,
      status: "pending_openai" as const,
      filePath: objectKey,
      snapshotId,
    },
    duplicatePoi,
  };
}

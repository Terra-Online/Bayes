import { nanoid } from "nanoid";

import { ApiError } from "@/lib/errors";
import { enqueueAutoModeration } from "@/queues/client/autoModeration";
import { getDuplicateImageMarkerSummary } from "@/repositories/submission-duplicates";
import {
  createPendingComment,
  findAcceptedComment,
  type CommentReceipt,
  type CreateCommentResult,
} from "@/repositories/submission/createComment";
import {
  createPendingImage,
  markImageModerationQueued,
} from "@/repositories/submission/createImage";
import type { CommentAttachment } from "@/services/ugc/contract/commentAttachment";
import { UGC_PUBLIC_IMAGE_CACHE_CONTROL } from "@/services/ugc/contract/imageDelivery";
import type { ImageReadScope } from "@/services/ugc/contract/imageScope";
import type { AuthUser, Bindings } from "@/types/app";

import {
  discardCommentAttachment,
  discardUnreferencedCommentAttachment,
  storeCommentAttachment,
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
  clientRequestId?: string;
  attachment?: CommentAttachment & { file: File };
  signal: AbortSignal;
  requestId?: string;
}

export async function submitComment(bindings: Bindings, input: SubmitCommentInput) {
  const { clientRequestId } = input;
  if (clientRequestId) {
    const receipt = await findAcceptedComment(bindings.DB, input.actor.uid, { clientRequestId });
    if (receipt) {
      return acknowledgeComment(bindings, receipt, true);
    }
  }

  const submissionId = nanoid(18);
  const attachment = input.attachment && {
    ...(await storeCommentAttachment(
      bindings,
      input.attachment.file,
      input.signal,
      input.requestId,
    )),
    spoiler: input.attachment.spoiler,
  };
  const created = await createPendingComment(bindings.DB, {
    id: submissionId,
    snapshotId: nanoid(12),
    clientRequestId,
    userId: input.actor.uid,
    markerId: input.markerId,
    poiHash: normalizePoiField(input.poiHash),
    poiType: normalizePoiField(input.poiType),
    content: input.content.trim(),
    parentId: input.parentId,
    attachment,
  }).catch(async (error: unknown): Promise<CreateCommentResult> => {
    // A simultaneous retry may have won the unique key, or D1 may have committed
    // our own transaction before losing the response. Both have a durable receipt.
    const lookup = clientRequestId ? { clientRequestId } : { submissionId };
    const receipt = await findAcceptedComment(bindings.DB, input.actor.uid, lookup).catch(
      () => null,
    );
    if (!receipt) {
      await discardUnreferencedCommentAttachment(bindings, attachment?.filePath);
      throw error;
    }
    if (attachment && receipt.filePath !== attachment.filePath) {
      await discardCommentAttachment(bindings, attachment.filePath);
    }
    return { outcome: "created", receipt };
  });
  if (created.outcome === "created") {
    return acknowledgeComment(bindings, created.receipt, Boolean(attachment || clientRequestId));
  }
  if (attachment) {
    await discardCommentAttachment(bindings, attachment.filePath);
  }
  // The parent can disappear after a concurrent copy of this reply is accepted.
  if (clientRequestId) {
    const receipt = await findAcceptedComment(bindings.DB, input.actor.uid, { clientRequestId });
    if (receipt) {
      return acknowledgeComment(bindings, receipt, true);
    }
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
  throw new ApiError(
    409,
    "PARENT_COMMENT_NOT_VISIBLE",
    "Replies can only target visible comments.",
  );
}

async function acknowledgeComment(
  bindings: Bindings,
  receipt: CommentReceipt,
  allowQueueBackfill: boolean,
) {
  if (receipt.needsModeration) {
    await enqueueAutoModeration(bindings, receipt.id, receipt.snapshotId).catch(
      (error: unknown) => {
        if (!allowQueueBackfill) {
          throw error;
        }
        console.warn("comment moderation enqueue deferred to backfill", receipt.id, error);
      },
    );
  }
  return {
    submission: {
      id: receipt.id,
      markerId: receipt.markerId,
      parentId: receipt.parentId,
      depth: receipt.depth,
      status: "pending_openai" as const,
      snapshotId: receipt.snapshotId,
      ...(receipt.spoiler === null ? {} : { attachment: { spoiler: Boolean(receipt.spoiler) } }),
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

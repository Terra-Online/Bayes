import { nanoid } from "nanoid";

import { sha256Hex } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { invalidateUploadCaches } from "@/publicRead/client/invalidate";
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
  lookupImage,
  markImageModerationQueued,
  recordImageHashes,
  type ImageReceipt,
  type NewImageSubmission,
} from "@/repositories/submission/createImage";
import { publicAttachments } from "@/services/ugc/contract/commentAttachment";
import { UGC_PUBLIC_IMAGE_CACHE_CONTROL } from "@/services/ugc/contract/imageDelivery";
import type { ImageReadScope } from "@/services/ugc/contract/imageScope";
import type { AuthUser, Bindings } from "@/types/app";

import { discardUploads, prepareAttachments, type UploadInput } from "./commentAttachment";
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

interface SubmitCommentInput extends UploadInput {
  actor: AuthUser;
  markerId: string;
  poiHash: string;
  poiType: string;
  content: string;
  parentId?: string;
  clientRequestId?: string;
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
  const { stored, paths } = await prepareAttachments(bindings, submissionId, input);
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
    attachments: stored,
  }).catch(async (error: unknown): Promise<CreateCommentResult> => {
    // A simultaneous retry may have won the unique key, or D1 may have committed
    // our own transaction before losing the response. Both have a durable receipt.
    const lookup = clientRequestId ? { clientRequestId } : { submissionId };
    const receipt = await findAcceptedComment(bindings.DB, input.actor.uid, lookup).catch(
      () => null,
    );
    if (!receipt) {
      await discardUploads(bindings, submissionId, paths, true);
      throw error;
    }
    if (receipt.id !== submissionId) {
      await discardUploads(bindings, submissionId, paths);
    }
    return { outcome: "created", receipt };
  });
  if (created.outcome === "created") {
    return acknowledgeComment(bindings, created.receipt, Boolean(paths.length || clientRequestId));
  }
  await discardUploads(bindings, submissionId, paths);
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
      ...(receipt.attachments ? { attachments: publicAttachments(receipt.attachments) } : {}),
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

async function existingImage(bindings: Bindings, image: NewImageSubmission, signal: AbortSignal) {
  const { existing, paths } = await lookupImage(bindings.DB, image);
  if (existing || !paths.length) {
    return existing;
  }

  // Only compare plausible legacy matches. Recheck visibility after the R2 reads.
  const files = [];
  for (const path of paths) {
    signal.throwIfAborted();
    const object = await bindings.UGC_BUCKET.get(path);
    if (!object) {
      continue;
    }
    if (object.size !== image.sizeBytes) {
      await object.body.cancel();
      continue;
    }
    files.push({ path, hash: await sha256Hex(await object.arrayBuffer()) });
  }
  if (!files.length) {
    return undefined;
  }
  const match = await recordImageHashes(bindings.DB, image, files);
  if (new Set(files.map((file) => file.hash)).size < files.length) {
    await invalidateUploadCaches({
      kind: "image",
      markerId: image.markerId,
      kv: bindings.OEM_KV,
    }).catch((error: unknown) => console.warn("Legacy image cache invalidation failed", error));
  }
  return match;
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

  const image: NewImageSubmission = {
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
    sha256: await sha256Hex(preparedImage.body),
  };
  const receipt = async (submission: ImageReceipt, reused: boolean) => ({
    submission,
    reused,
    duplicatePoi: await getDuplicateImageMarkerSummary(bindings.DB, {
      markerId: input.markerId,
      ...input.scope,
    }),
  });
  input.signal.throwIfAborted();
  const existing = await existingImage(bindings, image, input.signal);
  if (existing) {
    return receipt(existing, true);
  }

  input.signal.throwIfAborted();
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

  const winner = await createPendingImage(bindings.DB, image);
  if (winner) {
    // Only a confirmed lost race leaves our new key unreferenced. A database
    // timeout or queue failure can still have a committed snapshot.
    if (winner.filePath !== objectKey) {
      await bindings.UGC_BUCKET.delete(objectKey).catch((error: unknown) => {
        console.warn("Duplicate image cleanup failed", snapshotId, error);
      });
    }
    return receipt(winner, true);
  }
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
  return receipt(
    {
      id: submissionId,
      markerId: input.markerId,
      status: "pending_openai",
      filePath: objectKey,
      snapshotId,
    },
    false,
  );
}

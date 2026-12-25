import { nanoid } from "nanoid";

import { getImageUploadConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { hasSnapshotForFile } from "@/repositories/submission/imageAssets";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from "@/services/ugc/contract/attachmentLimits";
import type { StoredAttachment, AttachmentInput } from "@/services/ugc/contract/commentAttachment";
import type { Bindings } from "@/types/app";

import { extensionFromMime, validateUploadImage } from "./mime";
import { prepareImage } from "./prepareImage";

export interface UploadInput {
  attachments?: AttachmentInput[];
  files: File[];
  uploadPrefix: string;
  signal: AbortSignal;
  requestId?: string;
}

export async function discardUploads(
  bindings: Bindings,
  submissionId: string,
  paths: string[],
  uncertain = false,
) {
  for (const path of paths) {
    try {
      if (!uncertain || !(await hasSnapshotForFile(bindings.DB, submissionId, path))) {
        await bindings.UGC_BUCKET.delete(path);
      }
    } catch (error) {
      console.warn("Unattached comment image cleanup failed", path, error);
    }
  }
}

// Check all sources before starting transcoding. Only the selected baseline may supply retained IDs.
export async function prepareAttachments(
  bindings: Bindings,
  submissionId: string,
  input: UploadInput,
  previous: StoredAttachment[] = [],
) {
  const { files, attachments = [], uploadPrefix, signal, requestId } = input;
  if (
    files.length &&
    (bindings.COMMENT_ATTACHMENTS_ENABLED !== "true" || !["", "_test"].includes(uploadPrefix))
  ) {
    throw new ApiError(503, "UPLOADS_DISABLED", "Comment screenshots are unavailable.");
  }
  const config = getImageUploadConfig(bindings);
  config.maxUploadBytes = Math.min(15 * 1024 * 1024, config.maxUploadBytes);
  const retained = new Map(previous.map((item) => [item.id, item]));
  const indices = new Set<number>();
  const invalid = () =>
    new ApiError(
      422,
      "VALIDATION_ERROR",
      "Attachments must match the current version and files exactly.",
    );
  if (attachments.length > MAX_ATTACHMENTS) {
    throw invalid();
  }
  let total = 0;
  const plan = attachments.map((entry) => {
    if ("id" in entry) {
      const item = retained.get(entry.id);
      if (!item) {
        throw invalid();
      }
      retained.delete(entry.id);
      total += item.sourceSizeBytes;
      return { ...item, spoiler: entry.spoiler };
    }
    const file = files[entry.fileIndex];
    if (!file || indices.has(entry.fileIndex)) {
      throw invalid();
    }
    indices.add(entry.fileIndex);
    validateUploadImage(file, config);
    total += file.size;
    return { file, spoiler: entry.spoiler };
  });
  if (indices.size !== files.length) {
    throw invalid();
  }
  if (total > MAX_ATTACHMENT_BYTES) {
    throw new ApiError(422, "UPLOAD_SIZE_INVALID", "Combined attachments exceed 24 MiB.");
  }
  const stored: StoredAttachment[] = [];
  const paths: string[] = [];
  try {
    // Keep at most one decoded file in memory per request.
    for (const item of plan) {
      if ("id" in item) {
        stored.push(item);
        continue;
      }
      const image = await prepareImage(bindings, item.file, signal, requestId);
      const id = nanoid();
      const filePath = [
        uploadPrefix,
        "comment",
        submissionId,
        id + "." + extensionFromMime(image.mimeType),
      ]
        .filter(Boolean)
        .join("/");
      signal.throwIfAborted();
      paths.push(filePath);
      await bindings.UGC_BUCKET.put(filePath, image.body, {
        httpMetadata: { contentType: image.mimeType, cacheControl: "private, no-store" },
      });
      stored.push({
        id,
        filePath,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        sourceSizeBytes: item.file.size,
        spoiler: item.spoiler,
      });
    }
    return { stored, paths };
  } catch (error) {
    await discardUploads(bindings, submissionId, paths);
    throw error;
  }
}

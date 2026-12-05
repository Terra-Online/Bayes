import { nanoid } from "nanoid";

import { hasSnapshotForFile } from "@/repositories/submission/imageAssets";
import type { StoredImage } from "@/services/ugc/contract/commentAttachment";
import type { Bindings } from "@/types/app";

import { extensionFromMime } from "./mime";
import { prepareImage } from "./prepareImage";

export async function storeCommentAttachment(
  bindings: Bindings,
  file: File,
  signal: AbortSignal,
  requestId?: string,
): Promise<StoredImage> {
  const image = await prepareImage(bindings, file, signal, requestId);
  const filePath = `comment-attachments/${nanoid()}.${extensionFromMime(image.mimeType)}`;
  signal.throwIfAborted();
  await bindings.UGC_BUCKET.put(filePath, image.body, {
    httpMetadata: { contentType: image.mimeType, cacheControl: "private, no-store" },
    customMetadata: {
      sourceMimeType: image.sourceMimeType,
      convertedToWebp: String(image.converted),
    },
  });
  return { filePath, mimeType: image.mimeType, sizeBytes: image.sizeBytes };
}

export async function discardCommentAttachment(
  bindings: Bindings,
  filePath: string,
): Promise<void> {
  await bindings.UGC_BUCKET.delete(filePath).catch((error: unknown) => {
    console.warn("unattached comment image cleanup failed", filePath, error);
  });
}

export async function discardUnreferencedCommentAttachment(
  bindings: Bindings,
  filePath: string | undefined,
): Promise<void> {
  if (!filePath) {
    return;
  }
  try {
    // A failed write response can arrive after D1 commits the snapshot.
    if (!(await hasSnapshotForFile(bindings.DB, filePath))) {
      await discardCommentAttachment(bindings, filePath);
    }
  } catch (error) {
    console.warn("comment attachment reference check failed", filePath, error);
  }
}

import { getRuntimeConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import type { Bindings } from "@/types/app";

import { prepareUploadImageForStorage } from "./imagePreparation";
import { validateUploadImage } from "./mime";

export async function prepareImage(
  bindings: Bindings,
  file: File,
  signal: AbortSignal,
  requestId?: string,
) {
  const config = getRuntimeConfig(bindings);
  const normalizedMime = validateUploadImage(file, config);
  const preparedImage = await prepareUploadImageForStorage({
    body: await file.arrayBuffer(),
    mimeType: normalizedMime,
    transcoder: bindings.OEM_IMG_TRANS,
    signal,
    requestId,
  });
  if (preparedImage.sizeBytes <= 0 || preparedImage.sizeBytes > config.maxUploadBytes) {
    throw new ApiError(
      422,
      "UPLOAD_SIZE_INVALID",
      "Upload body size is invalid after processing.",
      {
        maxBytes: config.maxUploadBytes,
      },
    );
  }

  return { ...preparedImage, sourceMimeType: normalizedMime };
}

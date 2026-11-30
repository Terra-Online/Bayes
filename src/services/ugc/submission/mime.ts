import type { RuntimeConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";

function mimeFromFilename(filename: string): string {
  const ext = filename.trim().toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "avif":
      return "image/avif";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    default:
      return "";
  }
}

export function normalizeUploadMime(file: File): string {
  const mimeType = file.type.trim().toLowerCase();
  if (mimeType && mimeType !== "application/octet-stream") {
    return mimeType;
  }
  return mimeFromFilename(file.name);
}

export function extensionFromMime(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/avif":
      return "avif";
    case "image/heic":
      return "heic";
    case "image/heif":
      return "heif";
    default:
      return "bin";
  }
}

export function validateUploadImage(
  file: File,
  {
    allowedUploadMime,
    maxUploadBytes,
  }: Pick<RuntimeConfig, "allowedUploadMime" | "maxUploadBytes">,
): string {
  const mime = normalizeUploadMime(file);
  if (!allowedUploadMime.has(mime) || extensionFromMime(mime) === "bin") {
    throw new ApiError(422, "MIME_NOT_ALLOWED", "File MIME type is not allowed.");
  }
  if (file.size <= 0 || file.size > maxUploadBytes) {
    throw new ApiError(422, "UPLOAD_SIZE_INVALID", "Upload body size is invalid.", {
      maxBytes: maxUploadBytes,
    });
  }
  return mime;
}

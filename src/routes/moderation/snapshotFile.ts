import { ApiError } from "@/lib/errors";

export async function snapshotFileResponse(
  bucket: R2Bucket,
  image: { filePath: string; mimeType: string | null } | null,
) {
  const object = image && (await bucket.get(image.filePath));
  if (!object) {
    throw new ApiError(404, "IMAGE_NOT_FOUND", "Snapshot image not found.");
  }
  return new Response(object.body, {
    headers: {
      "Content-Type":
        object.httpMetadata?.contentType ?? image.mimeType ?? "application/octet-stream",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

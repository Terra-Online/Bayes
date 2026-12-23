import { ApiError } from "@/lib/errors";
import {
  getImageSubmissionByFilePath,
  getPublicSubmissionByFilePath,
} from "@/repositories/submission/imageAssets";
import { isUgcKeyAllowed } from "@/services/ugc/contract/imageScope";
import type { AuthUser, Bindings } from "@/types/app";

type ImageAssetAccess =
  | { kind: "public" }
  | { kind: "viewer"; actor: Pick<AuthUser, "uid" | "role"> };

interface LoadedImageAsset {
  object: R2ObjectBody;
  contentType: string;
}

export async function loadImageAsset(
  env: Pick<Bindings, "DB" | "UGC_BUCKET" | "UAT_ISOLATED">,
  input: { objectKey: string; access: ImageAssetAccess },
): Promise<LoadedImageAsset> {
  if (!isUgcKeyAllowed(env, input.objectKey)) {
    throw new ApiError(404, "IMAGE_NOT_FOUND", "Image file was not found.");
  }
  const access = input.access;
  const submission =
    access.kind === "public"
      ? await getPublicSubmissionByFilePath(env.DB, input.objectKey)
      : await getImageSubmissionByFilePath(env.DB, input.objectKey, {
          userId: access.actor.uid,
          includeAllOwners:
            access.actor.role === "p" || access.actor.role === "a" || access.actor.role === "r",
        });
  // Check access in SQL before selecting a row: snapshots and owners can share a key.
  if (!submission) {
    throw new ApiError(404, "IMAGE_NOT_FOUND", "Image file was not found.");
  }
  const object = await env.UGC_BUCKET.get(input.objectKey);
  if (!object) {
    throw new ApiError(404, "IMAGE_NOT_FOUND", "Image file was not found.");
  }
  return {
    object,
    contentType:
      object.httpMetadata?.contentType ?? submission.mimeType ?? "application/octet-stream",
  };
}

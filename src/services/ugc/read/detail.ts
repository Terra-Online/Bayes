import { ApiError } from "@/lib/errors";
import { readPublicCommentsFromWorkersCache } from "@/publicRead/client/client";
import { resolvePublicCommentCacheNamespace } from "@/publicRead/client/scope";
import {
  listActiveImagesByMarker,
  readDetailImagePages,
} from "@/repositories/submission/listImages";
import type { ImageReadScope } from "@/services/ugc/contract/imageScope";
import type { Bindings } from "@/types/app";

import { readCommentViewerFeed } from "./feeds";

export async function readPointDetail(
  env: Bindings,
  input: {
    markerId: string;
    scope: ImageReadScope;
    imageLimit: number;
    commentLimit: number;
    replyLimit: number;
    assetBaseUrl: string;
    privateAssetBaseUrl: string;
    viewer?: { uid: string; includeMine: boolean };
  },
) {
  const markerIds = [input.markerId];
  const page = {
    markerId: input.markerId,
    limit: input.imageLimit,
    assetBaseUrl: input.assetBaseUrl,
    ...input.scope,
  };
  async function readComments() {
    const result = await readPublicCommentsFromWorkersCache({
      markerIds,
      limit: input.commentLimit,
      replyLimit: input.replyLimit,
      cacheNamespace: resolvePublicCommentCacheNamespace(input.scope),
    });
    if (!result.ok) {
      const { status, code, message } = result.error;
      throw new ApiError(status, code, message);
    }
    if (!input.viewer) {
      return result.payload.items;
    }
    return readCommentViewerFeed(env.DB, {
      markerIds,
      viewerUserId: input.viewer.uid,
      publicComments: result.payload.items,
    });
  }

  // Only comments use the public cache. The gallery checks current visibility
  // even when the marker preview is still cached after a moderation change.
  const pages = input.viewer?.includeMine
    ? readDetailImagePages(env.DB, {
        ...page,
        userId: input.viewer.uid,
        privateAssetBaseUrl: input.privateAssetBaseUrl,
      })
    : {
        images: listActiveImagesByMarker(env.DB, { ...page, viewerUserId: input.viewer?.uid }),
        mine: [],
      };
  const [images, comments, mine] = await Promise.allSettled([
    pages.images,
    readComments(),
    pages.mine,
  ]);
  return { images, comments, mine };
}

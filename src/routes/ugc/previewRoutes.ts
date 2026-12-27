import { Hono } from "hono";
import type { z } from "zod";

import { getUgcReadConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { rateLimit } from "@/middleware/rate-limit";
import { readPublicPreviewsFromWorkersCache } from "@/publicRead/client/client";
import { resolvePublicImageCacheNamespace } from "@/publicRead/client/scope";
import { PREVIEW_CANDIDATES } from "@/publicRead/contract/markers";
import { operation } from "@/routes/openapi/operation";
import { previewsQuery, previewsResponse } from "@/routes/schema/ugc";
import { requireMarkerIds } from "@/routes/uploads/helpers";
import { publicReadResponse } from "@/routes/uploads/responses";
import { resolveImageScope, resolvePublicAssetBaseUrl } from "@/routes/uploads/scope";
import { selectPreviews } from "@/services/ugc/read/previews";
import type { AppEnv } from "@/types/app";

export function createRoutes() {
  return new Hono<AppEnv>().get(
    "/previews",
    operation("ugcListPreviews", "UGC", "Read public marker preview images", {
      query: previewsQuery,
      response: previewsResponse,
      errors: [429, 502, 503],
      description: `Ignores credentials. Among the latest ${PREVIEW_CANDIDATES} public images, prefer most upvotes, then earliest creation, then original order. Empty markers have null imageId and url. Failed markers appear only in failedMarkerIds. Only complete results are publicly cacheable.`,
    }),
    rateLimit("public"),
    async (c) => {
      const parsed = previewsQuery.safeParse(c.req.query());
      if (!parsed.success || c.req.queries("markerIds")?.length !== 1) {
        throw new ApiError(
          422,
          "VALIDATION_ERROR",
          "Invalid preview query.",
          parsed.error?.flatten(),
        );
      }
      const markerIds = [...new Set(requireMarkerIds(parsed.data, false))];
      if (markerIds.length > 100 || markerIds.some((id) => id.length > 128)) {
        throw new ApiError(
          422,
          "VALIDATION_ERROR",
          "Supply up to 100 markers of at most 128 characters each.",
        );
      }
      const config = getUgcReadConfig(c.env);
      const scope = resolveImageScope(c.req.raw, config.ugcUploadPathPrefix, parsed.data.scope);
      const result = await readPublicPreviewsFromWorkersCache({
        markerIds,
        cacheNamespace: resolvePublicImageCacheNamespace(scope),
        assetBaseUrl: resolvePublicAssetBaseUrl(c.req.url, config.ugcAssetBaseUrl),
      });
      if (!result.ok) {
        return publicReadResponse(result);
      }
      const payload = {
        ...result.payload,
        items: selectPreviews(markerIds, result.payload.items, result.payload.failedMarkerIds),
      } satisfies z.output<typeof previewsResponse>;
      // Null preview entries preserve empty markers but still need the short empty-list TTL.
      return publicReadResponse({ ...result, payload }, true, result.payload.items.length > 0);
    },
  );
}

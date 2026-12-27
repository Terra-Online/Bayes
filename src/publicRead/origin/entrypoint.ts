import { WorkerEntrypoint } from "cloudflare:workers";

import { withRequestTelemetry } from "@/lib/requestTelemetry";
import { toApiError } from "@/middleware/error-handler";
import { buildPublicReadMarkerTag, MarkerHashes } from "@/publicRead/contract/cacheKeys";
import {
  PUBLIC_EMPTY_IMAGE_LIST_CACHE_CONTROL,
  PUBLIC_IMAGE_LIST_CACHE_CONTROL,
} from "@/publicRead/contract/cachePolicy";
import {
  parsePublicReadNamespace,
  PREVIEW_CANDIDATES,
  PUBLIC_MARKER_IMAGE_CACHE_LIMIT,
  resolveScopeFromPublicReadNamespace,
  type PublicReadMarkerKind,
} from "@/publicRead/contract/markers";
import {
  normalizePublicReadMarkerIds,
  PUBLIC_READ_COMMENTS_PATH,
  PUBLIC_READ_IMAGES_PATH,
  PUBLIC_READ_PROGRESS_STATS_PATH,
  PUBLIC_READ_COLLECTION_PATH,
  parsePublicReadInteger,
} from "@/publicRead/contract/requests";
import { isSha256Hex } from "@/services/progress/manifest";
import { previewWinner } from "@/services/ugc/read/previews";
import type { Bindings } from "@/types/app";

import {
  listCachedPublicCommentsByMarker,
  PUBLIC_MARKER_COMMENT_EMPTY_TTL_SECONDS,
  PUBLIC_MARKER_COMMENT_POSITIVE_TTL_SECONDS,
} from "./markerComments";
import {
  listCachedPublicImagesByMarker,
  PUBLIC_MARKER_IMAGE_EMPTY_TTL_SECONDS,
  PUBLIC_MARKER_IMAGE_POSITIVE_TTL_SECONDS,
} from "./markerImages";
import { buildPublicProgressStatsResponse, buildPublicCollectionResponse } from "./progressStats";

function noStoreError(status: number, message: string): Response {
  return new Response(JSON.stringify({ code: "INVALID_PUBLIC_CACHE_REQUEST", message }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

async function buildMarkerTags(
  kind: PublicReadMarkerKind,
  markerIds: string[],
  hashes: MarkerHashes,
): Promise<string> {
  if (markerIds.length === 1) {
    return buildPublicReadMarkerTag(kind, markerIds[0]!, hashes);
  }
  return (
    await Promise.all(markerIds.map((markerId) => buildPublicReadMarkerTag(kind, markerId, hashes)))
  ).join(",");
}

export class PublicReadCache extends WorkerEntrypoint<Bindings> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    return withRequestTelemetry(
      request,
      "PublicReadCache",
      () => this.fetchResponse(request, url),
      url,
    );
  }

  private async fetchResponse(request: Request, url: URL): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return noStoreError(405, "Only GET and HEAD are supported.");
    }

    try {
      if (url.pathname === PUBLIC_READ_IMAGES_PATH) {
        return await this.fetchImages(url);
      }
      if (url.pathname === PUBLIC_READ_COMMENTS_PATH) {
        return await this.fetchComments(url);
      }
      if (url.pathname === PUBLIC_READ_PROGRESS_STATS_PATH) {
        return await this.fetchProgressStats(url);
      }
      if (url.pathname === PUBLIC_READ_COLLECTION_PATH) {
        return await buildPublicCollectionResponse(this.env.DB);
      }
    } catch (error) {
      const apiError = toApiError(error);
      console.error("[public-read] cache origin read failed", {
        path: url.pathname,
        code: apiError.code,
        error: error instanceof Error ? error.message : String(error),
      });
      return Response.json(
        { code: apiError.code, message: apiError.message },
        {
          status: apiError.status,
          headers: {
            "cache-control": "private, no-store",
            ...(apiError.status === 503 ? { "retry-after": "5" } : {}),
          },
        },
      );
    }
    return noStoreError(404, "Unknown public cache resource.");
  }

  async purgeMarker(kind: PublicReadMarkerKind, markerId: string): Promise<CachePurgeResult> {
    if ((kind !== "comment" && kind !== "image") || !markerId.trim()) {
      return {
        success: false,
        errors: [{ code: 400, message: "Invalid marker cache purge request." }],
      };
    }
    if (!this.ctx.cache) {
      return { success: true, errors: [] };
    }
    return this.ctx.cache.purge({
      tags: [await buildPublicReadMarkerTag(kind, markerId)],
    });
  }

  private async fetchImages(url: URL): Promise<Response> {
    const markerIds = normalizePublicReadMarkerIds(url.searchParams.getAll("markerId")).slice(
      0,
      100,
    );
    const limit = parsePublicReadInteger(
      url.searchParams.get("limit"),
      1,
      PUBLIC_MARKER_IMAGE_CACHE_LIMIT,
    );
    const namespace = parsePublicReadNamespace(url.searchParams.get("namespace"));
    const assetBaseUrl = url.searchParams.get("assetBaseUrl")?.trim();
    const preview = url.searchParams.get("preview") === "1";
    if (preview && (markerIds.length !== 1 || limit !== PREVIEW_CANDIDATES)) {
      return noStoreError(422, "Invalid preview cache request.");
    }
    if (markerIds.length === 0 || limit === null || !namespace || !assetBaseUrl) {
      return noStoreError(422, "Invalid public image cache request.");
    }

    const scope = resolveScopeFromPublicReadNamespace(namespace);
    const hashes = new MarkerHashes();
    const items = await listCachedPublicImagesByMarker({
      db: this.env.DB,
      kv: this.env.OEM_KV,
      markerIds,
      assetBaseUrl,
      pathPrefix: scope.pathPrefix,
      excludePathPrefix: scope.excludePathPrefix,
      limit,
      cacheNamespace: namespace,
      hashes,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });

    // KV still stores the canonical page. Only the separately keyed Workers
    // Cache response is projected, with the same tag, scope and expiry.
    return new Response(JSON.stringify({ items: preview ? previewWinner(items) : items }), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "Cache-Control":
          items.length > 0
            ? PUBLIC_IMAGE_LIST_CACHE_CONTROL
            : PUBLIC_EMPTY_IMAGE_LIST_CACHE_CONTROL,
        "Cloudflare-CDN-Cache-Control": `public, max-age=${
          items.length > 0
            ? PUBLIC_MARKER_IMAGE_POSITIVE_TTL_SECONDS
            : PUBLIC_MARKER_IMAGE_EMPTY_TTL_SECONDS
        }`,
        "Cache-Tag": await buildMarkerTags("image", markerIds, hashes),
        "x-oem-marker-kv-cache": "enabled",
      },
    });
  }

  private async fetchComments(url: URL): Promise<Response> {
    const markerIds = normalizePublicReadMarkerIds(url.searchParams.getAll("markerId")).slice(
      0,
      100,
    );
    const limit = parsePublicReadInteger(url.searchParams.get("limit"), 1, 50);
    const replyLimit = parsePublicReadInteger(url.searchParams.get("replyLimit"), 0, 10);
    const namespace = parsePublicReadNamespace(url.searchParams.get("namespace"));
    if (markerIds.length === 0 || limit === null || replyLimit === null || !namespace) {
      return noStoreError(422, "Invalid public comment cache request.");
    }

    const hashes = new MarkerHashes();
    const items = await listCachedPublicCommentsByMarker({
      db: this.env.DB,
      kv: this.env.OEM_KV,
      markerIds,
      limit,
      replyLimit,
      cacheNamespace: namespace,
      hashes,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });

    return new Response(JSON.stringify({ items }), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "Cache-Control": items.length > 0 ? "public, max-age=15" : "public, max-age=5",
        "Cloudflare-CDN-Cache-Control": `public, max-age=${
          items.length > 0
            ? PUBLIC_MARKER_COMMENT_POSITIVE_TTL_SECONDS
            : PUBLIC_MARKER_COMMENT_EMPTY_TTL_SECONDS
        }`,
        "Cache-Tag": await buildMarkerTags("comment", markerIds, hashes),
        "x-oem-marker-comment-kv-cache": "enabled",
      },
    });
  }

  private async fetchProgressStats(url: URL): Promise<Response> {
    const markerIndexHash = url.searchParams.get("markerIndexHash")?.trim().toLowerCase() ?? "";
    if (!isSha256Hex(markerIndexHash)) {
      return noStoreError(422, "Invalid progress stats cache request.");
    }
    return buildPublicProgressStatsResponse(this.env, markerIndexHash);
  }
}

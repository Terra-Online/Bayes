import { exports as workerExports } from "cloudflare:workers";

import { transientDependencyError } from "@/lib/errors";
import { buildPublicReadCacheKey, buildPublicReadMarkerTag } from "@/publicRead/contract/cacheKeys";
import {
  PUBLIC_MARKER_COMMENT_CACHE_LIMIT,
  PUBLIC_MARKER_COMMENT_REPLY_CACHE_LIMIT,
  PUBLIC_MARKER_IMAGE_CACHE_LIMIT,
  PREVIEW_CANDIDATES,
  type PublicMarkerListResponse,
  type PublicReadCacheNamespace,
  type PublicReadMarkerKind,
} from "@/publicRead/contract/markers";
import {
  buildMarkerSearch,
  buildProgressStatsSearchParams,
  buildPublicCommentOptions,
  buildPublicImageOptions,
  normalizePublicReadMarkerIds,
  PUBLIC_READ_CACHE_ORIGIN,
  PUBLIC_READ_COMMENTS_PATH,
  PUBLIC_READ_IMAGES_PATH,
  PUBLIC_READ_PROGRESS_STATS_PATH,
  PUBLIC_READ_COLLECTION_PATH,
} from "@/publicRead/contract/requests";
import type { PublicCommentNode, PublicSubmissionImage } from "@/repositories/submission/types";
import { selectCommentBranches } from "@/services/ugc/read/commentTree";
import { previewWinner, type PreviewImage } from "@/services/ugc/read/previews";

async function fetchPublicRead(path: string, search: string): Promise<Response> {
  // Keep request and cache key byte-identical, including form escaping.
  const url = PUBLIC_READ_CACHE_ORIGIN + path + (search ? `?${search}` : "");
  return workerExports.PublicReadCache.fetch(new Request(url), {
    cf: { cacheKey: buildPublicReadCacheKey(path, search) },
  });
}

function readFailure(status: number, message: string): PublicReadFailure {
  return { ok: false, error: { code: "PUBLIC_CACHE_READ_FAILED", status, message } };
}

async function readItems<T>(
  markerIds: string[],
  request: (markerId: string) => Promise<Response>,
  kind: PublicReadMarkerKind,
  selectItems: (items: T[]) => T[],
): Promise<PublicReadResult<T>> {
  if (markerIds.length === 1) {
    return readSingleItem(() => request(markerIds[0]!), kind, selectItems);
  }
  let nextIndex = 0;
  const results: Array<T[] | undefined> = new Array(markerIds.length);
  let failureStatus: number | undefined;
  const failures: Array<{
    stage: "fetch" | "body";
    upstreamStatus?: number;
    message: string;
    elapsedMs: number;
  }> = [];
  await Promise.all(
    Array.from({ length: Math.min(8, markerIds.length) }, async () => {
      while (nextIndex < markerIds.length) {
        const index = nextIndex++;
        const startedAt = Date.now();
        let stage: "fetch" | "body" = "fetch";
        let upstreamStatus: number | undefined;
        try {
          const response = await request(markerIds[index]!);
          upstreamStatus = response.status;
          if (!response.ok) {
            failureStatus ??= response.status;
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`Public cache read failed: ${response.status}`);
          }
          stage = "body";
          const payload = (await response.json()) as Partial<PublicMarkerListResponse<T>>;
          if (!Array.isArray(payload.items)) {
            throw new Error("Public cache response did not contain an items array.");
          }
          results[index] = selectItems(payload.items);
        } catch (reason) {
          if (transientDependencyError(reason)) {
            failureStatus = 503;
          }
          if (failures.length < 3) {
            failures.push({
              stage,
              upstreamStatus,
              message: (reason instanceof Error ? reason.message : String(reason)).slice(0, 300),
              elapsedMs: Date.now() - startedAt,
            });
          }
        }
      }
    }),
  );
  const items: T[] = [];
  const failedMarkerIds: string[] = [];

  for (const [index, result] of results.entries()) {
    if (result === undefined) {
      failedMarkerIds.push(markerIds[index]!);
      continue;
    }

    for (const item of result) {
      items.push(item);
    }
  }

  const failedCount = failedMarkerIds.length;
  // An empty marker is still a successful read and can accompany a partial list.
  const allFailed = failedCount > 0 && failedCount === markerIds.length;
  if (failedCount > 0) {
    console.error(
      allFailed ? "[public-read] all marker reads failed" : "[public-read] partial marker response",
      {
        kind,
        failedMarkerCount: failedCount,
        totalMarkerCount: markerIds.length,
        failures,
      },
    );
  }
  if (allFailed) {
    return readFailure(failureStatus ?? 502, "Public cache reads failed.");
  }
  return combinedResult(items, kind, failedMarkerIds);
}

async function readSingleItem<T>(
  request: () => Promise<Response>,
  kind: PublicReadMarkerKind,
  selectItems: (items: T[]) => T[],
): Promise<PublicReadResult<T>> {
  const startedAt = Date.now();
  let stage: "fetch" | "body" = "fetch";
  let upstreamStatus: number | undefined;
  try {
    const response = await request();
    upstreamStatus = response.status;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Public cache read failed: ${response.status}`);
    }
    stage = "body";
    const payload = (await response.json()) as { items?: T[] };
    if (!Array.isArray(payload.items)) {
      throw new Error("Public cache response did not contain an items array.");
    }
    return combinedResult(selectItems(payload.items), kind);
  } catch (reason) {
    const transient = Boolean(transientDependencyError(reason));
    console.error("[public-read] single marker read failed", {
      kind,
      stage,
      upstreamStatus,
      elapsedMs: Date.now() - startedAt,
      transient,
      message: (reason instanceof Error ? reason.message : String(reason)).slice(0, 300),
    });
    // A successful transport status cannot describe an unreadable cache body.
    const status = stage === "body" ? 502 : (upstreamStatus ?? 502);
    return readFailure(transient ? 503 : status, "Public cache reads failed.");
  }
}

export type PublicReadFailure = {
  ok: false;
  error: { code: "PUBLIC_CACHE_READ_FAILED"; status: number; message: string };
};

export type PublicReadSuccess<T> = {
  ok: true;
  payload: { items: T[] } & (
    | { partial: true; failedMarkerIds: string[] }
    | { partial?: false; failedMarkerIds?: never }
  );
  kind: PublicReadMarkerKind;
};

export type PublicReadResult<T> = PublicReadSuccess<T> | PublicReadFailure;

function combinedResult<T>(
  items: T[],
  kind: PublicReadMarkerKind,
  failedMarkerIds: string[] = [],
): PublicReadSuccess<T> {
  return {
    ok: true,
    payload: failedMarkerIds.length > 0 ? { items, partial: true, failedMarkerIds } : { items },
    kind,
  };
}

export async function readPublicImagesFromWorkersCache(payload: {
  markerIds: string[];
  limit: number;
  cacheNamespace: PublicReadCacheNamespace;
  assetBaseUrl: string;
}): Promise<PublicReadResult<PublicSubmissionImage>> {
  const markerIds = normalizePublicReadMarkerIds(payload.markerIds);
  const options = buildPublicImageOptions({
    limit: PUBLIC_MARKER_IMAGE_CACHE_LIMIT,
    cacheNamespace: payload.cacheNamespace,
    assetBaseUrl: payload.assetBaseUrl,
  });
  const request = (markerId: string) =>
    fetchPublicRead(PUBLIC_READ_IMAGES_PATH, buildMarkerSearch(markerId, options));
  return readItems<PublicSubmissionImage>(markerIds, request, "image", (images) =>
    images.slice(0, payload.limit),
  );
}

export function readPublicPreviewsFromWorkersCache(payload: {
  markerIds: string[];
  cacheNamespace: PublicReadCacheNamespace;
  assetBaseUrl: string;
}): Promise<PublicReadResult<PreviewImage>> {
  const options =
    buildPublicImageOptions({
      limit: PREVIEW_CANDIDATES,
      cacheNamespace: payload.cacheNamespace,
      assetBaseUrl: payload.assetBaseUrl,
    }) + "&preview=1";
  return readItems<PreviewImage>(
    normalizePublicReadMarkerIds(payload.markerIds),
    (markerId) => fetchPublicRead(PUBLIC_READ_IMAGES_PATH, buildMarkerSearch(markerId, options)),
    "image",
    // An older origin can return the full page during a rolling update.
    (items) => (items.length <= 1 ? items : previewWinner(items.slice(0, PREVIEW_CANDIDATES))),
  );
}

export async function readPublicCommentsFromWorkersCache(payload: {
  markerIds: string[];
  limit: number;
  replyLimit: number;
  cacheNamespace: PublicReadCacheNamespace;
}): Promise<PublicReadResult<PublicCommentNode>> {
  const markerIds = normalizePublicReadMarkerIds(payload.markerIds);
  const canonicalReplyLimit = payload.replyLimit > 0 ? PUBLIC_MARKER_COMMENT_REPLY_CACHE_LIMIT : 0;
  const options = buildPublicCommentOptions({
    limit: PUBLIC_MARKER_COMMENT_CACHE_LIMIT,
    replyLimit: canonicalReplyLimit,
    cacheNamespace: payload.cacheNamespace,
  });
  const request = (markerId: string) =>
    fetchPublicRead(PUBLIC_READ_COMMENTS_PATH, buildMarkerSearch(markerId, options));
  // The origin already applies the canonical branch limit to cached trees.
  const selectComments = (comments: PublicCommentNode[]) =>
    payload.replyLimit === canonicalReplyLimit
      ? comments.slice(0, payload.limit)
      : selectCommentBranches(comments, payload.limit, payload.replyLimit);
  return readItems(markerIds, request, "comment", selectComments);
}

export function fetchCollectionRatesFromWorkersCache(): Promise<Response> {
  return fetchPublicRead(PUBLIC_READ_COLLECTION_PATH, "");
}

export async function fetchProgressStatsFromWorkersCache(
  markerIndexHash: string,
): Promise<Response> {
  const searchParams = buildProgressStatsSearchParams(markerIndexHash);
  return fetchPublicRead(PUBLIC_READ_PROGRESS_STATS_PATH, searchParams.toString());
}

export async function purgePublicMarkerResponseCache(
  kind: PublicReadMarkerKind,
  markerId: string,
): Promise<void> {
  try {
    const result = await workerExports.PublicReadCache.purgeMarker(kind, markerId);
    if (!result.success) {
      console.warn("Workers Cache marker purge failed", {
        kind,
        markerTag: await buildPublicReadMarkerTag(kind, markerId),
        errors: result.errors,
      });
    }
  } catch (error) {
    console.warn("Workers Cache marker purge failed", {
      kind,
      markerTag: await buildPublicReadMarkerTag(kind, markerId),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export type { PublicMarkerListResponse } from "@/publicRead/contract/markers";

export {
  PUBLIC_EMPTY_IMAGE_LIST_CACHE_CONTROL,
  PUBLIC_IMAGE_LIST_CACHE_CONTROL,
} from "@/publicRead/contract/cachePolicy";

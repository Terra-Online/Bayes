import type { PublicReadCacheNamespace } from "./markers";

export const PUBLIC_READ_CACHE_ORIGIN = "https://public-read-cache.internal";
export const PUBLIC_READ_IMAGES_PATH = "/images";
export const PUBLIC_READ_COMMENTS_PATH = "/comments";
export const PUBLIC_READ_PROGRESS_STATS_PATH = "/progress-stats";
export const PUBLIC_READ_COLLECTION_PATH = "/collection-rates";

export function normalizePublicReadMarkerIds(markerIds: string[]): string[] {
  if (markerIds.length === 1) {
    const markerId = markerIds[0]!.trim();
    return markerId ? [markerId] : [];
  }
  return [...new Set(markerIds.map((markerId) => markerId.trim()).filter(Boolean))].sort();
}

// Marker requests are cached separately, but share every field after markerId.
// Keep URLSearchParams form encoding for anything outside its literal character set.
export function buildMarkerSearch(markerId: string, options: string): string {
  const marker = /^[a-zA-Z0-9*._-]+$/.test(markerId)
    ? `markerId=${markerId}`
    : new URLSearchParams({ markerId }).toString();
  return `${marker}&${options}`;
}

export function buildPublicImageOptions(payload: {
  limit: number;
  cacheNamespace: PublicReadCacheNamespace;
  assetBaseUrl: string;
}): string {
  const searchParams = new URLSearchParams();
  searchParams.set("limit", String(payload.limit));
  searchParams.set("namespace", payload.cacheNamespace);
  searchParams.set("assetBaseUrl", payload.assetBaseUrl);
  return searchParams.toString();
}

export function buildPublicCommentOptions(payload: {
  limit: number;
  replyLimit: number;
  cacheNamespace: PublicReadCacheNamespace;
}): string {
  // The cache request uses fixed integer caps and a closed namespace enum.
  // Only the marker field, encoded separately, can contain form metacharacters.
  return `limit=${payload.limit}&version=4&replyLimit=${payload.replyLimit}&namespace=${payload.cacheNamespace}`;
}

export function buildProgressStatsSearchParams(markerIndexHash: string): URLSearchParams {
  return new URLSearchParams({ markerIndexHash: markerIndexHash.trim().toLowerCase() });
}

export function parsePublicReadInteger(
  value: string | null,
  minimum: number,
  maximum: number,
): number | null {
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}

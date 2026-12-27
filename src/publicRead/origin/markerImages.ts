import { sha256Hex } from "@/lib/crypto";
import { DEFAULT_KV_READ_CACHE_TTL_SECONDS, getJsonFromKv, putJsonToKv } from "@/lib/kvJson";
import type { MarkerHashes } from "@/publicRead/contract/cacheKeys";
import {
  PUBLIC_MARKER_IMAGE_CACHE_LIMIT,
  type PublicImageCacheNamespace,
} from "@/publicRead/contract/markers";
import { listActiveImagesByMarker } from "@/repositories/submission/listImages";
import type { PublicSubmissionImage } from "@/repositories/submission/types";

export const PUBLIC_MARKER_IMAGE_POSITIVE_TTL_SECONDS = 90 * 24 * 60 * 60;
export const PUBLIC_MARKER_IMAGE_EMPTY_TTL_SECONDS = 60 * 60;

const PUBLIC_IMAGE_CACHE_NAMESPACES = ["default", "test", "prod"] as const;

type PublicMarkerImageCacheEntry = {
  items: PublicSubmissionImage[];
};

function getPublicMarkerImageCacheKey(
  namespace: PublicImageCacheNamespace,
  markerHash: string,
): string {
  const version = "v4";
  return `ugc:marker-images:${version}:${namespace}:${markerHash}`;
}

async function readPublicMarkerImageCache(
  kv: KVNamespace,
  key: string,
): Promise<PublicSubmissionImage[] | null> {
  const entry = await getJsonFromKv<PublicMarkerImageCacheEntry>(kv, key, {
    cacheTtl: DEFAULT_KV_READ_CACHE_TTL_SECONDS,
  });
  if (!entry || !Array.isArray(entry.items)) {
    return null;
  }

  return entry.items;
}

async function writePublicMarkerImageCache(
  kv: KVNamespace,
  key: string,
  items: PublicSubmissionImage[],
): Promise<void> {
  const expirationTtl =
    items.length > 0
      ? PUBLIC_MARKER_IMAGE_POSITIVE_TTL_SECONDS
      : PUBLIC_MARKER_IMAGE_EMPTY_TTL_SECONDS;

  await putJsonToKv(kv, key, { items }, { expirationTtl });
}

export async function deletePublicMarkerImageCache(
  kv: KVNamespace | undefined,
  markerId: string,
): Promise<void> {
  if (!kv) {
    return;
  }

  const markerHash = await sha256Hex(markerId);
  await Promise.all(
    PUBLIC_IMAGE_CACHE_NAMESPACES.map(async (namespace) => {
      await kv.delete(getPublicMarkerImageCacheKey(namespace, markerHash));
    }),
  );
}

function groupPublicImagesByMarker(
  markerIds: string[],
  images: PublicSubmissionImage[],
): Map<string, PublicSubmissionImage[]> {
  const grouped = new Map<string, PublicSubmissionImage[]>();
  markerIds.forEach((markerId) => grouped.set(markerId, []));
  images.forEach((image) => {
    const bucket = grouped.get(image.markerId);
    if (bucket) {
      bucket.push(image);
    }
  });
  return grouped;
}

function flattenPublicImagesByMarker(
  markerIds: string[],
  grouped: Map<string, PublicSubmissionImage[]>,
  limit: number,
): PublicSubmissionImage[] {
  return markerIds.flatMap((markerId) => (grouped.get(markerId) ?? []).slice(0, limit));
}

export async function listCachedPublicImagesByMarker(payload: {
  db: D1Database;
  kv?: KVNamespace;
  markerIds: string[];
  assetBaseUrl: string;
  pathPrefix?: string;
  excludePathPrefix?: string;
  limit: number;
  cacheNamespace: PublicImageCacheNamespace;
  hashes?: MarkerHashes;
  waitUntil: (promise: Promise<unknown>) => void;
}): Promise<PublicSubmissionImage[]> {
  const { kv, hashes, cacheNamespace } = payload;
  const keyFor = (digest: string) => getPublicMarkerImageCacheKey(cacheNamespace, digest);
  const missingIds: string[] = [];
  const single = payload.markerIds.length === 1;
  if (kv && single) {
    const id = payload.markerIds[0]!;
    const images = await readPublicMarkerImageCache(
      kv,
      keyFor(await (hashes?.get(id) ?? sha256Hex(id))),
    );
    if (images) {
      return images.slice(0, payload.limit);
    }
    missingIds.push(id);
  }

  const grouped = new Map<string, PublicSubmissionImage[]>();
  if (kv && !single) {
    const cacheResults = await Promise.all(
      [...new Set(payload.markerIds)].map(async (markerId) => ({
        markerId,
        images: await readPublicMarkerImageCache(
          kv,
          keyFor(await (hashes?.get(markerId) ?? sha256Hex(markerId))),
        ),
      })),
    );

    cacheResults.forEach(({ markerId, images }) => {
      if (images) {
        grouped.set(markerId, images);
      } else {
        missingIds.push(markerId);
      }
    });
  } else if (!kv) {
    missingIds.push(...new Set(payload.markerIds));
  }

  for (let offset = 0; offset < missingIds.length; offset += 100) {
    const markerIds = missingIds.slice(offset, offset + 100);
    const items = await listActiveImagesByMarker(payload.db, {
      markerIds,
      assetBaseUrl: payload.assetBaseUrl,
      pathPrefix: payload.pathPrefix,
      excludePathPrefix: payload.excludePathPrefix,
      limit: PUBLIC_MARKER_IMAGE_CACHE_LIMIT,
    });
    const loaded = groupPublicImagesByMarker(markerIds, items);
    for (const [markerId, values] of loaded) {
      grouped.set(markerId, values);
    }
    if (kv) {
      payload.waitUntil(
        Promise.all(
          markerIds.map(async (markerId) =>
            writePublicMarkerImageCache(
              kv,
              keyFor(await (hashes?.get(markerId) ?? sha256Hex(markerId))),
              loaded.get(markerId)!,
            ),
          ),
        ).catch(() => undefined),
      );
    }
  }

  return flattenPublicImagesByMarker(payload.markerIds, grouped, payload.limit);
}

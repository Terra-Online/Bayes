import { buildPublicUgcAssetUrl } from "@/lib/publicUgcAssets";
import { listAllImageFilePaths } from "@/repositories/submission-review";
import { isUgcKeyAllowed, TEST_OBJECT_PREFIX } from "@/services/ugc/contract/imageScope";
import type { Bindings } from "@/types/app";

export type OrphanImageObject = {
  key: string;
  url: string;
  sizeBytes: number;
  uploadedAt: string;
  etag: string;
  contentType: string | null;
  sourceMimeType: string | null;
  convertedToWebp: boolean;
  storageClass: string;
};

export type OrphanImageReport = {
  generatedAt: string;
  items: OrphanImageObject[];
  stats: {
    r2ObjectCount: number;
    r2SizeBytes: number;
    referencedFileCount: number;
    orphanObjectCount: number;
    orphanSizeBytes: number;
  };
};

export async function getOrphanImages(
  env: Pick<Bindings, "DB" | "UGC_BUCKET" | "UAT_ISOLATED">,
  assetBaseUrl: string,
): Promise<OrphanImageReport> {
  const prefix = env.UAT_ISOLATED === "true" ? TEST_OBJECT_PREFIX : undefined;
  const referencedPaths = new Set<string>();
  for (const key of await listAllImageFilePaths(env.DB)) {
    if (isUgcKeyAllowed(env, key)) {
      referencedPaths.add(key);
    }
  }
  const items: OrphanImageObject[] = [];
  let cursor: string | undefined;
  let r2ObjectCount = 0;
  let r2SizeBytes = 0;

  do {
    const listed = await env.UGC_BUCKET.list({
      prefix,
      cursor,
      limit: 1000,
    });

    for (const object of listed.objects) {
      if (!isUgcKeyAllowed(env, object.key)) {
        continue;
      }
      r2ObjectCount++;
      r2SizeBytes += object.size;
      if (referencedPaths.has(object.key)) {
        continue;
      }
      const metadata = await env.UGC_BUCKET.head(object.key);
      items.push({
        key: object.key,
        url: buildPublicUgcAssetUrl(assetBaseUrl, object.key),
        sizeBytes: object.size,
        uploadedAt: object.uploaded.toISOString(),
        etag: object.etag,
        contentType: metadata?.httpMetadata?.contentType ?? null,
        sourceMimeType: metadata?.customMetadata?.sourceMimeType ?? null,
        convertedToWebp: metadata?.customMetadata?.convertedToWebp === "true",
        storageClass: object.storageClass,
      });
    }

    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  items.sort(
    (left, right) =>
      right.uploadedAt.localeCompare(left.uploadedAt) || left.key.localeCompare(right.key),
  );

  return {
    generatedAt: new Date().toISOString(),
    items,
    stats: {
      r2ObjectCount,
      r2SizeBytes,
      referencedFileCount: referencedPaths.size,
      orphanObjectCount: items.length,
      orphanSizeBytes: items.reduce((total, item) => total + item.sizeBytes, 0),
    },
  };
}

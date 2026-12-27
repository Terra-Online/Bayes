import { sha256Hex } from "@/lib/crypto";

import type { PublicReadMarkerKind } from "./markers";
import { PUBLIC_READ_COMMENTS_PATH, PUBLIC_READ_IMAGES_PATH } from "./requests";

export function buildPublicReadCacheKey(
  path: string,
  searchParams: URLSearchParams | string,
): string {
  const version =
    path === PUBLIC_READ_COMMENTS_PATH || path === PUBLIC_READ_IMAGES_PATH ? "v4" : "v3";
  const search = searchParams.toString();
  const versionedPath = `/${version}${path}`;
  return search ? `${versionedPath}?${search}` : versionedPath;
}

// Only short numeric point IDs are eligible for cross-request reuse. Digests
// are independent of namespace, visibility and content. Never retain I/O.
const pointHashes = new Map<string, string>();

// The read, background KV fill and Cache-Tag can share completed digests.
// Each call retains its own lifetime and never waits for another request.
export class MarkerHashes {
  private readonly hashes = new Map<string, string>();

  async get(markerId: string): Promise<string> {
    let hash = this.hashes.get(markerId) ?? pointHashes.get(markerId);
    if (!hash) {
      hash = await sha256Hex(markerId);
      this.hashes.set(markerId, hash);
      if (/^[0-9]{1,16}$/.test(markerId)) {
        if (pointHashes.size >= 512) {
          pointHashes.clear();
        }
        pointHashes.set(markerId, hash);
      }
    }
    return hash;
  }
}

export async function buildPublicReadMarkerTag(
  kind: PublicReadMarkerKind,
  markerId: string,
  hashes?: MarkerHashes,
): Promise<string> {
  return `ugc-${kind}:${await (hashes?.get(markerId) ?? sha256Hex(markerId))}`;
}

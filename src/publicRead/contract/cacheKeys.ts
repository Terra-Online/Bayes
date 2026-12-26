import { sha256Hex } from "@/lib/crypto";

import type { PublicReadMarkerKind } from "./markers";
import { PUBLIC_READ_COMMENTS_PATH } from "./requests";

export function buildPublicReadCacheKey(path: string, searchParams: URLSearchParams): string {
  const version = path === PUBLIC_READ_COMMENTS_PATH ? "v4" : "v3";
  const search = searchParams.toString();
  const versionedPath = `/${version}${path}`;
  return search ? `${versionedPath}?${search}` : versionedPath;
}

export async function buildPublicReadMarkerTag(
  kind: PublicReadMarkerKind,
  markerId: string,
): Promise<string> {
  return `ugc-${kind}:${await sha256Hex(markerId)}`;
}

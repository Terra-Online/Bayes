import type { EndfieldBindingRow } from "@/repositories/binding/types";
import { clearHttpHeatmapSampler } from "@/services/heatmap/sampler";
import type { PositionCacheEntry } from "@/services/official/locator/types";
import type { Bindings } from "@/types/app";

const MAX_CACHE_ENTRIES = 1000;
export const POSITION_CACHE_FRESH_MS = 250;
export const POSITION_CACHE_STALE_MS = 2_500;

type LocatorCache = {
  secret?: string;
  wsBaseUrl?: string;
  revision: number;
  positions: Map<string, PositionCacheEntry>;
};
const caches = new WeakMap<D1Database, LocatorCache>();

export function getLocatorCache(env: Bindings): LocatorCache {
  const secret = env.ENDFIELD_CREDENTIAL_SECRET ?? env.BETTER_AUTH_SECRET;
  let cache = caches.get(env.DB);
  if (!cache || cache.secret !== secret || cache.wsBaseUrl !== env.ENDFIELD_WS_BASE_URL) {
    cache = {
      secret,
      wsBaseUrl: env.ENDFIELD_WS_BASE_URL,
      revision: 0,
      positions: new Map(),
    };
    caches.set(env.DB, cache);
  }
  return cache;
}

function cacheValue<T>(cache: Map<string, T>, key: string, value: T): void {
  // A single active stream is already the newest entry on every frame.
  if (cache.size > 1) {
    cache.delete(key);
  }
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value!);
  }
}

export function deleteLocatorCaches(env: Bindings, uid: string): void {
  clearHttpHeatmapSampler(env.DB, uid);
  const cache = getLocatorCache(env);
  cache.revision += 1;
  const prefix = `[${JSON.stringify(uid)},`;
  for (const key of cache.positions.keys()) {
    if (key.startsWith(prefix)) {
      cache.positions.delete(key);
    }
  }
}

export function readPositionCache(env: Bindings, key: string): PositionCacheEntry | undefined {
  return getLocatorCache(env).positions.get(key);
}

export function writePositionCache(env: Bindings, key: string, entry: PositionCacheEntry): void {
  cacheValue(getLocatorCache(env).positions, key, entry);
}

export function getPositionCacheKey(
  uid: string,
  binding: Pick<EndfieldBindingRow, "provider" | "server_id" | "role_id" | "binding_version">,
): string {
  return JSON.stringify([
    uid,
    binding.provider,
    Number(binding.server_id),
    binding.role_id,
    binding.binding_version,
  ]);
}

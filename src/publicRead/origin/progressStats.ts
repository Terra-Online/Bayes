import { getJsonFromKv, MIN_KV_EXPIRATION_TTL_SECONDS, putJsonToKv } from "@/lib/kvJson";
import { readPublicCollection } from "@/repositories/progressCollection";
import type { Bindings } from "@/types/app";

export async function buildPublicCollectionResponse(db: D1Database) {
  const row = await readPublicCollection(db);
  if (!row || Date.now() - row.as_of > 2 * 60 * 60_000) {
    return Response.json(
      { code: "COLLECTION_UNAVAILABLE", message: "No recent collection snapshot." },
      { status: 503, headers: { "cache-control": "private, no-store", "retry-after": "60" } },
    );
  }
  return new Response(row.public_json, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=60",
      "cloudflare-cdn-cache-control": "public, max-age=60",
    },
  });
}

export const PROGRESS_STATS_HTTP_MAX_AGE_SECONDS = 10;
export const PROGRESS_STATS_KV_TTL_SECONDS = MIN_KV_EXPIRATION_TTL_SECONDS;

function buildProgressStatsCacheKey(markerIndexHash: string): string {
  const version = "v2";
  return `progress:stats:${version}:${markerIndexHash}`;
}

function jsonResponse(payload: unknown, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(payload), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

export async function buildPublicProgressStatsResponse(
  env: Bindings,
  markerIndexHash: string,
): Promise<Response> {
  const kvKey = buildProgressStatsCacheKey(markerIndexHash);
  const cached = await getJsonFromKv<unknown>(env.OEM_KV, kvKey);
  if (cached) {
    return jsonResponse(cached, {
      "Cache-Control": `public, max-age=${PROGRESS_STATS_HTTP_MAX_AGE_SECONDS}`,
      "Cloudflare-CDN-Cache-Control": `public, max-age=${PROGRESS_STATS_KV_TTL_SECONDS}`,
      "x-oem-kv-cache": "hit",
    });
  }

  const id = env.OEM_STATS_DO.idFromName(markerIndexHash);
  const stub = env.OEM_STATS_DO.get(id);
  const url = new URL("https://progress-stats/state");
  url.searchParams.set("markerIndexHash", markerIndexHash);
  const response = await stub.fetch(new Request(url, { method: "GET" }));
  if (!response.ok) {
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const payload = await response
    .clone()
    .json()
    .catch(() => null);
  if (payload) {
    await putJsonToKv(env.OEM_KV, kvKey, payload, {
      expirationTtl: PROGRESS_STATS_KV_TTL_SECONDS,
    }).catch(() => undefined);
  }

  return jsonResponse(payload, {
    "Cache-Control": `public, max-age=${PROGRESS_STATS_HTTP_MAX_AGE_SECONDS}`,
    "Cloudflare-CDN-Cache-Control": `public, max-age=${PROGRESS_STATS_KV_TTL_SECONDS}`,
    "x-oem-kv-cache": "miss",
  });
}

import { Hono } from "hono";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { z } from "zod";

import { getHeatmapConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { operation } from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/heatmap";
import { parseTilePath } from "@/services/heatmap/objectKeys";
import {
  manifestCacheControl,
  readManifest,
  readPublicTile,
  snapshotAccessUntil,
} from "@/services/heatmap/publicRead";
import type { AppEnv } from "@/types/app";

type HeatmapContext = Pick<Context, "executionCtx"> & { req: { url: string } };
const cachedEncoding = "x-heatmap-cache-encoding";

function cacheRepresentation(response: Response): Response {
  const copy = response.clone();
  const encoding = copy.headers.get("Content-Encoding");
  if (!encoding) {
    return copy;
  }
  // Keep gzip bytes opaque to the Cache API, which applies transport encoding.
  const headers = new Headers(copy.headers);
  headers.delete("Content-Encoding");
  headers.set(cachedEncoding, encoding);
  return new Response(copy.body, { status: copy.status, headers });
}

function wireRepresentation(cached: Response): Response {
  const encoding = cached.headers.get(cachedEncoding);
  if (!encoding) {
    return cached;
  }
  const headers = new Headers(cached.headers);
  headers.delete(cachedEncoding);
  headers.set("Content-Encoding", encoding);
  return new Response(cached.body, { status: cached.status, headers, encodeBody: "manual" });
}

async function publicResponse(
  c: HeatmapContext,
  path: string,
  load: () => Promise<Response>,
  cacheUntil = Infinity,
): Promise<Response> {
  const cache = (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default;
  // At the deadline only the authoritative reader can decide if the snapshot is still current.
  if (!cache || Date.now() >= cacheUntil) {
    return load();
  }
  // Cache only the shared representation. The app adds CORS and the request ID afterward.
  const key = new Request(new URL(path, c.req.url));
  const cached = await cache.match(key).catch(() => undefined);
  if (cached && Date.now() < cacheUntil) {
    return wireRepresentation(cached);
  }
  const response = await load();
  if (response.ok && !response.headers.get("Cache-Control")?.includes("max-age=0")) {
    const store = cache.put(key, cacheRepresentation(response)).catch(() => undefined);
    c.executionCtx.waitUntil(store);
  }
  return response;
}

function json(value: unknown): Response {
  return Response.json(value, { headers: { "Cache-Control": manifestCacheControl } });
}

function notFound(): never {
  throw new ApiError(404, "HEATMAP_TILE_NOT_FOUND", "The heatmap tile is invalid or unpublished.");
}

type TileVariables = { heatmapPath: NonNullable<ReturnType<typeof parseTilePath>> };
const requireTilePath = createMiddleware<AppEnv<TileVariables>>(async (c, next) => {
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    c.set("heatmapPath", parseTilePath(new URL(c.req.url).pathname) ?? notFound());
  }
  await next();
});

function conditionalResponse(response: Response, validators: string | undefined): Response {
  const tag = response.headers.get("ETag");
  if (
    !tag ||
    !validators?.split(",").some((value) => {
      const validator = value.trim();
      return validator === "*" || validator.replace(/^W\//, "") === tag;
    })
  ) {
    return response;
  }
  void response.body?.cancel().catch(() => undefined);
  const headers = new Headers({
    ETag: tag,
    "Cache-Control": response.headers.get("Cache-Control")!,
  });
  // Revalidation must not restart a cached snapshot's remaining lifetime.
  for (const name of ["Date", "Age"]) {
    const value = response.headers.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  return new Response(null, { status: 304, headers });
}

export function createRoutes() {
  return new Hono<AppEnv<{ requestId: string }>>()
    .get(
      "/heatmap",
      operation("getHeatmapManifest", "Locator", "Read a public heatmap manifest", {
        query: docs.manifestQuery,
        errors: [503],
        response: docs.heatmapManifest,
        description:
          "Choose the current version, the past 120 days, or all published activity. The default is current. The tileUrl is a template with lod, tx and tz.",
      }),
      async (c) => {
        const query = new URL(c.req.url).searchParams;
        const parsed = docs.manifestQuery.safeParse(Object.fromEntries(query));
        if (
          !parsed.success ||
          query.getAll("scene").length !== 1 ||
          query.getAll("window").length > 1
        ) {
          throw new ApiError(
            422,
            "HEATMAP_RANGE_INVALID",
            "Select a scene and a supported heatmap window.",
          );
        }
        const { scene, window } = parsed.data;
        const { policyEpoch, versionStartHour } = getHeatmapConfig(c.env);
        const canonical = new URLSearchParams({ scene, epoch: policyEpoch, window });
        if (window === "current" && versionStartHour !== undefined) {
          canonical.set("versionStart", String(versionStartHour));
        }
        return publicResponse(c, `/locator/heatmap?${canonical}`, async () =>
          json(
            (await readManifest(c.env, scene, window)) satisfies z.output<
              typeof docs.heatmapManifest
            >,
          ),
        );
      },
    )
    .use("/heatmap/v1/*", requireTilePath)
    .get(
      "/heatmap/v1/:epoch/:scene/*",
      operation("getHeatmapTile", "Locator", "Read a published binary heatmap tile", {
        errors: [404, 503],
        description:
          "Follow a tileUrl from the manifest. Published keys use p/window/publishedThroughHour/0/tx/tz.hm.",
        parameters: [
          { name: "epoch", in: "path", required: true, schema: { type: "string" } },
          { name: "scene", in: "path", required: true, schema: { type: "string" } },
          { name: "path", in: "path", required: true, schema: { type: "string" } },
          { name: "If-None-Match", in: "header", schema: { type: "string" } },
        ],
        responses: {
          200: {
            description: "HM01 tile. The response may be gzip encoded.",
            headers: { ETag: { schema: { type: "string" } } },
            content: {
              "application/octet-stream": { schema: { type: "string", format: "binary" } },
            },
          },
          204: { description: "Published range with no released cells for this tile." },
          304: { description: "The supplied validator matches the published tile." },
        },
      }),
      async (c) => {
        const path = c.get("heatmapPath");
        const key = new URL(c.req.url);
        key.search = "";
        if (path.target.window === "current") {
          const { versionStartHour } = getHeatmapConfig(c.env);
          if (versionStartHour !== undefined) {
            key.searchParams.set("versionStart", String(versionStartHour));
          }
        }
        const response = await publicResponse(
          c,
          key.pathname + key.search,
          async () => {
            const { object, maxAge } = (await readPublicTile(c.env, path)) ?? notFound();
            const headers = new Headers({
              "Cache-Control": `public, max-age=${maxAge}, s-maxage=${maxAge}, no-transform`,
            });
            if (!object) {
              return new Response(null, { status: 204, headers });
            }
            headers.set("ETag", object.etag);
            headers.set("Content-Type", "application/octet-stream");
            if (object.encoding === "gzip") {
              headers.set("Content-Encoding", "gzip");
            }
            return new Response(object.body, { headers, encodeBody: "manual" });
          },
          snapshotAccessUntil(path.target.through),
        );
        return conditionalResponse(response, c.req.header("If-None-Match"));
      },
    );
}

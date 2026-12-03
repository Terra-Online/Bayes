import { Hono } from "hono";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { z } from "zod";

import { getHeatmapConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { operation } from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/heatmap";
import { utcHour } from "@/services/heatmap/contract";
import { parseTilePath } from "@/services/heatmap/objectKeys";
import {
  manifestCacheControl,
  parseUtcDay,
  parseUtcHour,
  readCalendar,
  readManifest,
  readPublicTile,
  type HeatmapRange,
  type ManifestSelection,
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
): Promise<Response> {
  const cache = (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default;
  if (!cache) {
    return load();
  }
  // Cache only the shared representation. The app adds CORS and the request ID afterward.
  const key = new Request(new URL(path, c.req.url));
  const cached = await cache.match(key).catch(() => undefined);
  if (cached) {
    return wireRepresentation(cached);
  }
  const response = await load();
  if (response.ok && !response.headers.get("Cache-Control")?.includes("max-age=0")) {
    const store = cache.put(key, cacheRepresentation(response)).catch(() => undefined);
    c.executionCtx.waitUntil(store);
  }
  return response;
}

function getSelection(query: URLSearchParams): ManifestSelection | undefined {
  const parsed = docs.manifestQuery.safeParse(Object.fromEntries(query));
  if (
    !parsed.success ||
    ["scene", "window", "from", "to"].some((key) => query.getAll(key).length > 1)
  ) {
    return undefined;
  }
  const { window, from, to } = parsed.data;
  if (window !== undefined) {
    return from === undefined && to === undefined ? { window } : undefined;
  }
  return getRange(from, to, parseUtcHour);
}

function getRange(
  from: string | undefined,
  to: string | undefined,
  parse: (text: string) => number | undefined,
): HeatmapRange | undefined {
  if (from === undefined || to === undefined) {
    return undefined;
  }
  const start = parse(from);
  const end = parse(to);
  return start !== undefined && end !== undefined ? { from: start, to: end } : undefined;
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
  return new Response(null, {
    status: 304,
    headers: { ETag: tag, "Cache-Control": response.headers.get("Cache-Control")! },
  });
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
          "Send one preset window or both from and to. Custom intervals are half-open, whole UTC hours. A 422 includes publishedThrough and detailFrom in details. Each block's tileUrl is a template with lod, tx and tz.",
      }),
      async (c) => {
        const query = new URL(c.req.url).searchParams;
        const scene = query.get("scene") ?? "";
        const selection = getSelection(query);
        const now = Date.now();
        const load = async () =>
          json(
            (await readManifest(c.env, scene, selection, now)) satisfies z.output<
              typeof docs.heatmapManifest
            >,
          );
        if (!selection) {
          return load();
        }
        const { policyEpoch, detailRetentionDays } = getHeatmapConfig(c.env);
        const canonical = new URLSearchParams({
          scene,
          epoch: policyEpoch,
          detail: String(detailRetentionDays),
        });
        if ("window" in selection) {
          canonical.set("window", selection.window);
        } else {
          canonical.set("from", String(selection.from));
          canonical.set("to", String(selection.to));
          canonical.set("clockHour", String(utcHour(now)));
        }
        return publicResponse(c, `/locator/heatmap?${canonical}`, load);
      },
    )
    .get(
      "/heatmap/days",
      operation("getHeatmapDays", "Locator", "Read released totals for UTC calendar days", {
        query: docs.heatmapDaysQuery,
        errors: [503],
        response: docs.heatmapDays,
        description:
          "The from date is inclusive and the to date is exclusive. A count of zero means published hours had no released activity. Null means there are no available published hours.",
      }),
      async (c) => {
        const query = new URL(c.req.url).searchParams;
        const scene = query.get("scene") ?? "";
        const unique = ["scene", "from", "to"].every((name) => query.getAll(name).length === 1);
        const parsed = docs.heatmapDaysQuery.safeParse(Object.fromEntries(query));
        const range =
          unique && parsed.success
            ? getRange(parsed.data.from, parsed.data.to, parseUtcDay)
            : undefined;
        const now = Date.now();
        const load = async () =>
          json(
            (await readCalendar(c.env, scene, range, now)) satisfies z.output<
              typeof docs.heatmapDays
            >,
          );
        if (!range) {
          return load();
        }
        const { policyEpoch, detailRetentionDays } = getHeatmapConfig(c.env);
        const canonical = new URLSearchParams({
          scene,
          epoch: policyEpoch,
          from: String(range.from),
          to: String(range.to),
          detail: String(detailRetentionDays),
          clockHour: String(utcHour(now)),
        });
        return publicResponse(c, `/locator/heatmap/days?${canonical}`, load);
      },
    )
    .use("/heatmap/v1/*", requireTilePath)
    .get(
      "/heatmap/v1/:epoch/:scene/*",
      operation("getHeatmapTile", "Locator", "Read a published binary heatmap tile", {
        errors: [404, 503],
        description:
          "Follow a tileUrl from the manifest. UTC block keys use b/startHour/span/0/tx/tz.hm and preset keys use p/window/publishedThroughHour/0/tx/tz.hm.",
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
        const response = await publicResponse(c, new URL(c.req.url).pathname, async () => {
          const { object, maxAge } = (await readPublicTile(c.env, path, Date.now())) ?? notFound();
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
        });
        return conditionalResponse(response, c.req.header("If-None-Match"));
      },
    );
}

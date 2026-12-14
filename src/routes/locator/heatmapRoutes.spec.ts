import { gunzipSync } from "node:zlib";

import type { ExecutionContext } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createApp } from "@/app";
import { D1HeatmapObjectStore } from "@/repositories/heatmap/objectStore";
import { hourMs, utcHour } from "@/services/heatmap/contract";
import { encodeTile } from "@/services/heatmap/tile";
import { createMockBindings } from "@/test/bindings";
import {
  createTestDatabase,
  createTestHeatmapDatabase,
  type TestDatabase,
} from "@/test/database/createTestDatabase";
import type { Bindings } from "@/types/app";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  exports: {
    get PublicReadCache() {
      throw new Error("The heatmap owns its own public cache.");
    },
  },
}));
vi.mock("@cloudflare/containers", () => ({ getRandom: vi.fn() }));

const epoch = "v2";
const scene = "base01_lv001";
const from = "2026-12-02T08:00:00.000Z";
const to = "2026-12-02T09:00:00.000Z";
const hour = utcHour(Date.parse(from));
const path = `/locator/heatmap/v1/${epoch}/${scene}/p/current/${hour + 1}/0`;
const tile = `${path}/-1/-1.hm`;
const manifest = `/locator/heatmap?scene=${scene}`;

let primary: TestDatabase;
let heatmapDb: TestDatabase;
let env: Bindings;
let waits: Promise<unknown>[];
let app: ReturnType<typeof createApp>;
let request: (path: string, init?: RequestInit) => Promise<Response>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-02T09:05:00Z"));
  primary = createTestDatabase();
  heatmapDb = createTestHeatmapDatabase();
  env = createMockBindings({ DB: primary.db, heatmapDb: heatmapDb.db }).bindings;
  env.API_DOCS_ENABLED = "true";
  env.BETTER_AUTH_URL = "https://api.example.test";
  const context: ExecutionContext = {
    waitUntil: (work) => waits.push(work),
    passThroughOnException() {},
    props: {},
  };
  waits = [];
  app = createApp();
  request = async (path, init) =>
    app.request(`https://api.example.test${path}`, init, env, context);
  heatmapDb.sqlite
    .prepare("INSERT INTO hm_epoch (epoch, starts_at, min_contributors) VALUES (?, ?, 5)")
    .run(epoch, hour);
  heatmapDb.sqlite
    .prepare("INSERT INTO hm_head VALUES (?, ?, ?, 1, ?)")
    .run(epoch, scene, hour + 1, to);
  const body = (await encodeTile(new Map([[1020, 5n]])))!;
  await new D1HeatmapObjectStore(heatmapDb.db).putMany([
    {
      ...body,
      key: tile.replace("/locator/heatmap/v1/", ""),
    },
  ]);
});

afterEach(async () => {
  await Promise.all(waits);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  primary.close();
  heatmapDb.close();
});

it("defaults to the current window and exposes only the three supported windows", async () => {
  const reply = await request(manifest);
  expect(reply.status).toBe(200);
  expect(reply.headers.get("Cache-Control")).toBe("public, max-age=60, s-maxage=300");
  expect(await reply.json()).toEqual({
    v: 1,
    policyEpoch: "v2",
    gridVersion: 2,
    scene,
    mapId: "base01",
    levelId: scene,
    floor: 0,
    cellSize: 2,
    from,
    to,
    publishedThrough: to,
    detailFrom: from,
    tileSize: 256,
    lods: [0],
    blocks: [{ from, to, tileUrl: `${path.slice(0, -1)}{lod}/{tx}/{tz}.hm` }],
  });
  expect(await (await request(`${manifest}&window=120d`)).json()).toMatchObject({
    blocks: [
      { tileUrl: `/locator/heatmap/v1/${epoch}/${scene}/p/120d/${hour + 1}/{lod}/{tx}/{tz}.hm` },
    ],
  });
  expect(await (await request(`${manifest}&window=all`)).json()).toMatchObject({
    blocks: [
      { tileUrl: `/locator/heatmap/v1/${epoch}/${scene}/p/all/${hour + 1}/{lod}/{tx}/{tz}.hm` },
    ],
  });
  for (const input of [
    "window=24h",
    "window=7d",
    "window=30d",
    "window=90d",
    "window=current&window=all",
    `from=${from}&to=${to}`,
  ]) {
    const error = await request(`${manifest}&${input}`);
    expect(error.status).toBe(422);
    expect(await error.json()).toMatchObject({ code: "HEATMAP_RANGE_INVALID" });
  }
});

it("scopes the current window to HEATMAP_VERSION_START and returns empty blocks before it starts", async () => {
  const previousStart = "2026-12-01T00:00:00Z";
  env.HEATMAP_VERSION_START = previousStart;
  expect(await (await request(manifest)).json()).toMatchObject({
    from,
    to,
    publishedThrough: to,
    blocks: [{ from, to }],
  });

  heatmapDb.sqlite
    .prepare("UPDATE hm_head SET published_through = ? WHERE scene = ?")
    .run(hour + 3, scene);
  const midStart = new Date((hour + 1) * hourMs).toISOString();
  const midTo = new Date((hour + 3) * hourMs).toISOString();
  env.HEATMAP_VERSION_START = midStart;
  expect(await (await request(manifest)).json()).toMatchObject({
    from: midStart,
    to: midTo,
    publishedThrough: midTo,
    detailFrom: from,
    blocks: [
      {
        from: midStart,
        to: midTo,
        tileUrl: `/locator/heatmap/v1/${epoch}/${scene}/p/current/${hour + 3}/{lod}/{tx}/{tz}.hm`,
      },
    ],
  });

  env.HEATMAP_VERSION_START = midTo;
  expect(await (await request(manifest)).json()).toMatchObject({
    from: null,
    to: null,
    publishedThrough: midTo,
    detailFrom: from,
    blocks: [],
  });
});

it("normalizes cache lookups across origins and credentials and keeps empty, unpublished, and cached tiles distinct", async () => {
  const pending = new Map<string, Response>();
  const cache = {
    async match(key: Request) {
      key.headers.forEach(() => {
        throw new Error("Public cache key carried request headers.");
      });
      return pending.get(key.url)?.clone();
    },
    async put(key: Request, response: Response) {
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(response.headers.get("x-request-id")).toBeNull();
      pending.set(key.url, response);
    },
  };
  vi.stubGlobal("caches", { default: cache });
  const first = await request(`${tile}?ignored=1`, {
    headers: { origin: "https://opendfieldmap.org", cookie: "session=one", "x-request-id": "one" },
  });
  expect(first.status).toBe(200);
  expect(
    gunzipSync(Buffer.from(await first.arrayBuffer()))
      .subarray(0, 4)
      .toString(),
  ).toBe("HM01");
  expect(first.headers.get("Access-Control-Allow-Origin")).toBe("https://opendfieldmap.org");
  expect(first.headers.get("Access-Control-Expose-Headers")).toContain("ETag");
  const tag = first.headers.get("ETag")!;
  await Promise.all(waits.splice(0));
  const queriesBeforeCacheHit = heatmapDb.queries.length;

  const repeat = await request(`${tile}?ignored=2`, {
    headers: {
      origin: "https://opendfieldmap.cn",
      cookie: "session=two",
      "x-request-id": "two",
      "If-None-Match": `"elsewhere", W/${tag}`,
    },
  });
  expect(repeat.status).toBe(304);
  expect(repeat.headers.get("ETag")).toBe(tag);
  expect(repeat.headers.get("Access-Control-Allow-Origin")).toBe("https://opendfieldmap.cn");
  expect(repeat.headers.get("x-request-id")).toBe("two");
  expect(pending.size).toBe(1);
  expect(heatmapDb.queries).toHaveLength(queriesBeforeCacheHit);
  env.HEATMAP_VERSION_START = to;
  expect((await request(tile)).status).toBe(404);
  delete env.HEATMAP_VERSION_START;

  const empty = await request(`${path}/0/0.hm`);
  expect(empty.status).toBe(204);
  expect(empty.headers.get("ETag")).toBeNull();
  for (const invalid of [
    `${path}/-0/-1.hm`,
    `${path}/-1/%2D1.hm`,
    `${path}/-1/-1.hm/extra`,
    `${path}/0/0.png`,
    `/locator/heatmap/v1/${epoch}/${scene}/b/${hour + 1}/1/0/-1/-1.hm`,
    `/locator/heatmap/v1/${epoch}`,
  ]) {
    const response = await request(invalid);
    expect(response.status, invalid).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  }
});

it("caps cache lifetimes and denies superseded snapshots after 48 hours even when stored", async () => {
  heatmapDb.sqlite.prepare("UPDATE hm_head SET published_through = ?").run(hour + 2);
  vi.setSystemTime((hour + 49) * hourMs - 25_000);
  const cached = await request(tile);
  const cacheControl = "public, max-age=25, s-maxage=25, no-transform";
  expect(cached.headers.get("Cache-Control")).toBe(cacheControl);
  expect((await request(`${path}/0/0.hm`)).headers.get("Cache-Control")).toBe(cacheControl);

  const date = new Date().toUTCString();
  vi.setSystemTime(Date.now() + 24_000);
  cached.headers.set("Date", date);
  cached.headers.set("Age", "24");
  vi.stubGlobal("caches", { default: { match: async () => cached } });
  const validated = await request(tile, {
    headers: { "If-None-Match": cached.headers.get("ETag")! },
  });
  expect(validated.status).toBe(304);
  expect(validated.headers.get("Cache-Control")).toBe(cacheControl);
  expect(validated.headers.get("Date")).toBe(date);
  expect(validated.headers.get("Age")).toBe("24");

  vi.setSystemTime((hour + 49) * hourMs);
  expect((await request(tile)).status).toBe(404);
  expect((await request(tile, { method: "HEAD" })).status).toBe(404);
  expect((await request(tile, { headers: { "If-None-Match": "*" } })).status).toBe(404);
  expect((await request(`${path}/0/0.hm`)).status).toBe(404);
  expect(heatmapDb.sqlite.prepare("SELECT key, expires_at FROM hm_object").get()).toEqual({
    key: tile.replace("/locator/heatmap/v1/", ""),
    expires_at: null,
  });
});

it("rechecks access if the read crosses the public deadline", async () => {
  heatmapDb.sqlite.prepare("UPDATE hm_head SET published_through = ?").run(hour + 2);
  const deadline = (hour + 49) * hourMs;
  vi.setSystemTime(deadline - 100);
  const read = D1HeatmapObjectStore.prototype.getMany;
  const slow = vi
    .spyOn(D1HeatmapObjectStore.prototype, "getMany")
    .mockImplementationOnce(async function (this: D1HeatmapObjectStore, keys) {
      const result = await read.call(this, keys);
      vi.setSystemTime(deadline + 150);
      return result;
    });
  try {
    expect((await request(tile)).status).toBe(404);
    expect(slow).toHaveBeenCalledOnce();
  } finally {
    slow.mockRestore();
  }
});

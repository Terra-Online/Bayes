import { gunzipSync } from "node:zlib";

import type { ExecutionContext } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createApp } from "@/app";
import { D1HeatmapObjectStore } from "@/repositories/heatmap/objectStore";
import { hourMs, utcHour } from "@/services/heatmap/contract";
import { runHeatmapMaintenance } from "@/services/heatmap/publisher";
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

const epoch = "v1";
const scene = "base01_lv001";
const from = "2026-12-02T08:00:00.000Z";
const to = "2026-12-02T09:00:00.000Z";
const hour = utcHour(Date.parse(from));
const path = `/locator/heatmap/v1/${epoch}/${scene}/b/${hour}/1/0`;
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
      expiresAt: (hour + 2161) * hourMs,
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

it("returns an anonymous manifest and schema-backed range errors with the available bounds", async () => {
  const reply = await request(`${manifest}&from=${from}&to=${to}`);
  expect(reply.status).toBe(200);
  expect(reply.headers.get("Cache-Control")).toBe("public, max-age=60, s-maxage=300");
  expect(await reply.json()).toEqual({
    v: 1,
    policyEpoch: "v1",
    gridVersion: 1,
    scene,
    mapId: "base01",
    levelId: scene,
    floor: 0,
    cellSize: 16,
    from,
    to,
    publishedThrough: to,
    detailFrom: from,
    tileSize: 32,
    lods: [0],
    blocks: [{ from, to, tileUrl: `${path.slice(0, -1)}{lod}/{tx}/{tz}.hm` }],
    daysUrl: `/locator/heatmap/days?scene=${scene}`,
  });
  for (const input of [
    `window=24h&from=${from}&to=${to}`,
    `from=2026-12-02T08:30:00Z&to=${to}`,
    `from=2026-12-02T07:00:00Z&to=${to}`,
    `from=${from}&to=2026-12-02T10:00:00Z`,
    "window=7d&window=24h",
  ]) {
    const error = await request(`${manifest}&${input}`);
    expect(error.status).toBe(422);
    expect(await error.json()).toMatchObject({
      code: "HEATMAP_RANGE_INVALID",
      details: { publishedThrough: to, detailFrom: from },
    });
  }
  const days = await request(`/locator/heatmap/days?scene=${scene}&from=2026-09-01&to=2026-12-03`);
  expect(days.status).toBe(422);
});

it("reports only the published hours still available on the oldest calendar date", async () => {
  const hoursBeforeExpiry = hour + 2160;
  const day = Math.floor(hour / 24);
  heatmapDb.sqlite
    .prepare(
      "INSERT INTO hm_day (epoch, scene, day, released_count, published_hours) VALUES (?, ?, ?, 12, 2)",
    )
    .run(epoch, scene, day);
  heatmapDb.sqlite.prepare("UPDATE hm_head SET published_through = ?").run(hour + 2);
  const release = heatmapDb.sqlite.prepare(
    "INSERT INTO hm_release (epoch, scene, hour, state, released_count, updated_at) VALUES (?, ?, ?, 'published', ?, ?)",
  );
  release.run(epoch, scene, hour, 5, to);
  release.run(epoch, scene, hour + 1, 7, to);
  const calendar = `/locator/heatmap/days?scene=${scene}&from=2026-12-02&to=2026-12-03`;

  vi.setSystemTime((hoursBeforeExpiry + 1) * hourMs);
  const partial = await request(calendar);
  expect(partial.status).toBe(200);
  expect((await partial.json<{ days: unknown[] }>()).days).toEqual([
    { date: "2026-12-02", releasedCount: 7, publishedHours: 1, complete: false },
  ]);

  vi.setSystemTime((hoursBeforeExpiry + 2) * hourMs);
  const expired = await request(calendar);
  expect((await expired.json<{ days: unknown[] }>()).days).toEqual([
    { date: "2026-12-02", releasedCount: null, publishedHours: 0, complete: false },
  ]);
  await runHeatmapMaintenance(env);
  expect(heatmapDb.sqlite.prepare("SELECT released_count FROM hm_release").all()).toEqual([]);
  expect(heatmapDb.sqlite.prepare("SELECT released_count FROM hm_day").all()).toEqual([
    { released_count: 12 },
  ]);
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
  heatmapDb.sqlite.exec("DELETE FROM hm_object");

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

  const empty = await request(`${path}/0/0.hm`);
  expect(empty.status).toBe(204);
  expect(empty.headers.get("ETag")).toBeNull();
  for (const invalid of [
    `${path}/-0/-1.hm`,
    `${path}/-1/%2D1.hm`,
    `${path}/-1/-1.hm/extra`,
    `${path}/0/0.png`,
    `/locator/heatmap/v1/v1/${scene}/b/${hour + 1}/1/0/-1/-1.hm`,
    "/locator/heatmap/v1/v1",
  ]) {
    const response = await request(invalid);
    expect(response.status, invalid).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  }
});

it("caps binary and negative cache lifetimes at the detail-retention boundary", async () => {
  vi.setSystemTime((hour + 2161) * hourMs - 25_000);
  expect((await request(tile)).headers.get("Cache-Control")).toBe(
    "public, max-age=25, s-maxage=25, no-transform",
  );
  expect((await request(`${path}/0/0.hm`)).headers.get("Cache-Control")).toBe(
    "public, max-age=25, s-maxage=25, no-transform",
  );
  vi.setSystemTime((hour + 2161) * hourMs);
  expect((await request(tile)).status).toBe(404);
  const expired = await request(`${manifest}&from=${from}&to=${to}`);
  expect(expired.status).toBe(422);
  expect(await expired.json()).toMatchObject({ details: { publishedThrough: to, detailFrom: to } });
});

import { createHash, randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { admitCell } from "@/repositories/heatmap/admission";
import { D1HeatmapObjectStore, R2HeatmapObjectStore } from "@/repositories/heatmap/objectStore";
import type { HeatmapObject } from "@/repositories/heatmap/objectStore";
import { createMockBindings } from "@/test/bindings";
import { createTestDatabase, createTestHeatmapDatabase } from "@/test/database/createTestDatabase";

import {
  cellObservation,
  coverHours,
  hourMs,
  maxDetailHours,
  tileSize,
  tileOf,
  utcHour,
} from "./contract";
import { parseTilePath } from "./objectKeys";
import { readManifest, readPublicTile } from "./publicRead";
import { runHeatmapMaintenance } from "./publisher";
import { decodeTile, encodeTile } from "./tile";

describe("frozen heatmap grid", () => {
  it("uses the live Dijiang axes and preserves negative grid and tile indices", () => {
    const position = {
      mapId: " BASE01_LV001 ",
      levelId: "base01_lv001",
      isOnline: true,
      pos: { x: -50, y: 2.41, z: 0 },
    };
    expect(cellObservation(position)?.cell).toEqual({ scene: "base01_lv001", cx: -25, cz: 0 });
    expect(tileOf(-25, -257)).toEqual({ tx: -1, tz: -2, lx: 231, lz: 255 });
    expect(cellObservation({ ...position, pos: { x: -49, y: 2.41, z: 1 } })).toEqual({
      cell: { scene: "base01_lv001", cx: -25, cz: 0 },
      inside: true,
    });
    expect(cellObservation({ ...position, pos: { x: -47, y: 2.41, z: 1 } })).toEqual({
      cell: { scene: "base01_lv001", cx: -24, cz: 0 },
      inside: true,
    });
    expect(cellObservation({ ...position, isOnline: false })).toBeUndefined();
    expect(cellObservation({ ...position, pos: { ...position.pos, y: Infinity } })).toBeUndefined();
    expect(cellObservation({ ...position, pos: { ...position.pos, x: -10_000 } })).toBeUndefined();
  });

  it("resolves outdoor overlap before checking the map and the selected level bounds", () => {
    const observe = (x: number, z: number) =>
      cellObservation({ mapId: "map02", levelId: "", isOnline: true, pos: { x, y: 400, z } });
    // Level 11 beats level 4 on clearance. The next point belongs to three polygons.
    expect(observe(-1880, -1500)?.cell).toEqual({ scene: "map02_lv011", cx: -940, cz: -750 });
    expect(observe(-670, -950)?.cell).toEqual({ scene: "map02_lv001", cx: -335, cz: -475 });
    // The only matching polygon is indie_dg016, which needs an explicit level.
    expect(observe(360, 680)).toBeUndefined();
  });

  it("keeps the same XZ on the separate authored tiers of Si’s Painting", () => {
    const position = {
      mapId: "map02",
      levelId: "map02_lv010",
      isOnline: true,
      pos: { x: 910, y: 297, z: 1138 },
    };
    expect(cellObservation(position)?.cell).toEqual({ scene: "map02_lv010.f2", cx: 455, cz: 569 });
    expect(cellObservation({ ...position, levelId: "" })).toEqual(cellObservation(position));
    expect(cellObservation({ ...position, pos: { ...position.pos, y: 269 } })?.cell).toEqual({
      scene: "map02_lv010.f1",
      cx: 455,
      cz: 569,
    });
    expect(cellObservation({ ...position, pos: { ...position.pos, y: 400 } })?.cell?.scene).toBe(
      "map02_lv010",
    );
    expect(
      cellObservation({
        ...position,
        levelId: "indie_dg016",
        pos: { x: 10, y: 0, z: 20 },
      })?.cell.scene,
    ).toBe("indie_dg016");
    expect(cellObservation({ ...position, mapId: "map01" })).toBeUndefined();
    expect(cellObservation({ ...position, levelId: "map02_lv999" })).toBeUndefined();
  });

  it("covers the full 120-day detail horizon and longer version spans with bounded aligned blocks", () => {
    expect(coverHours(3, 14)).toEqual([
      { start: 3, hours: 1 },
      { start: 4, hours: 4 },
      { start: 8, hours: 4 },
      { start: 12, hours: 2 },
    ]);
    let most = 0;
    for (let start = 490_000; start < 492_048; start++) {
      for (const length of [1, 31, 63, 127, 255, 511, 1023, 2047, 2880]) {
        const cover = coverHours(start, start + length);
        most = Math.max(most, cover.length);
        if (
          cover.some(
            (block, i) =>
              block.hours > 2048 ||
              block.start % block.hours !== 0 ||
              (i > 0 && cover[i - 1].start + cover[i - 1].hours !== block.start),
          ) ||
          cover.at(-1)!.start + cover.at(-1)!.hours !== start + length
        ) {
          throw new Error("The aligned intervals leave a gap or overlap.");
        }
      }
    }
    expect(most).toBeLessThanOrEqual(24);
    const wide = coverHours(491_520, 491_520 + 5000);
    expect(wide.every((block) => block.hours <= 2048)).toBe(true);
    expect(wide.reduce((sum, block) => sum + block.hours, 0)).toBe(5000);
  });

  it("writes the HM01 header, unsigned 64-bit counts, and a strong validator over the stored bytes", async () => {
    const wide = new Map([
      [63, 0x1_0203_0405n],
      [65535, 1n << 32n],
    ]);
    const tile = await encodeTile(wide);
    expect(tile?.encoding).toBe("gzip");
    expect(decodeTile(tile!)).toEqual(wide);
    const wire = Buffer.from(tile!.body);
    const decoded = gunzipSync(wire);
    expect(decoded.subarray(0, 8).toString("hex")).toBe("484d303102080000");
    expect(decoded.byteLength).toBe(524_296);
    expect(decoded.readBigUInt64LE(8 + 63 * 8)).toBe(0x1_0203_0405n);
    expect(decoded.readBigUInt64LE(8 + 62 * 8)).toBe(0n);
    expect(tile?.etag).toBe(`"${createHash("sha256").update(wire).digest("hex")}"`);
    expect(await encodeTile(new Map([[63, 0n]]))).toBeUndefined();
    const raw = randomBytes(tileSize * tileSize * 4);
    const dense = new Map(
      Array.from({ length: tileSize * tileSize }, (_, i) => [i, BigInt(raw.readUInt32LE(i * 4))]),
    );
    const identity = await encodeTile(dense);
    expect(identity?.encoding).toBe("identity");
    expect(decodeTile(identity!)).toEqual(new Map([...dense].filter(([, n]) => n !== 0n)));
  });
});

const epoch = "v2";
const scene = "base01_lv001";
const first = utcHour(Date.parse("2026-12-02T00:00:00Z"));
const at = (hour: number) => hour * hourMs + 5 * 60_000;
const position = { scene, cx: -25, cz: -4 };
const positionIndex = 252 * 256 + 231;

describe("migration-backed heatmap publication fixtures", () => {
  const databases: ReturnType<typeof createTestHeatmapDatabase>[] = [];
  afterEach(() => {
    for (const db of databases.splice(0)) {
      db.close();
    }
  });

  function fixture(level = scene) {
    const primary = createTestDatabase();
    const heatmapDb = createTestHeatmapDatabase();
    databases.push(primary, heatmapDb);
    const env = createMockBindings({ DB: primary.db, heatmapDb: heatmapDb.db }).bindings;
    env.HEATMAP_PUBLISH_ENABLED = "1";
    // Limit this publisher fixture to the scene under test. The native fixture
    // also tests initial epoch and scene registration.
    heatmapDb.sqlite
      .prepare("INSERT INTO hm_epoch (epoch, starts_at, min_contributors) VALUES (?, ?, 5)")
      .run(epoch, first);
    heatmapDb.sqlite
      .prepare("INSERT INTO hm_head VALUES (?, ?, ?, 0, ?)")
      .run(epoch, level, first, new Date(at(first)).toISOString());
    return { heatmapDb, env };
  }

  async function contribute(db: D1Database, hour: number, n: number, cell = position) {
    for (let account = 0; account < n; account++) {
      const tag = new Uint8Array(16);
      new DataView(tag.buffer).setUint32(0, account, true);
      new DataView(tag.buffer).setInt32(4, cell.cx, true);
      new DataView(tag.buffer).setInt32(8, cell.cz, true);
      await admitCell(db, {
        ...cell,
        epoch,
        hour,
        tag: tag.buffer,
        receiptKey: new ArrayBuffer(16),
        nowHour: hour,
        minContributors: 5,
      });
    }
  }

  async function tileAt(env: ReturnType<typeof fixture>["env"], path: string, timestamp: number) {
    return readPublicTile(env, parseTilePath(path)!, timestamp);
  }

  it("seals across UTC midnight and never rolls four contributors into any aggregate", async () => {
    const { env, heatmapDb } = fixture();
    await contribute(heatmapDb.db, first, 4);
    await contribute(heatmapDb.db, first + 1, 4);
    await contribute(heatmapDb.db, first + 23, 4);
    await runHeatmapMaintenance(env, (first + 1) * hourMs + 4 * 60_000 + 59_999);
    expect(
      await tileAt(
        env,
        `/locator/heatmap/v1/${epoch}/${scene}/p/120d/${first + 1}/0/-1/-1.hm`,
        at(first + 1),
      ),
    ).toBeUndefined();
    await runHeatmapMaintenance(env, at(first + 1));
    expect(
      (
        await tileAt(
          env,
          `/locator/heatmap/v1/${epoch}/${scene}/p/120d/${first + 1}/0/-1/-1.hm`,
          at(first + 1),
        )
      )?.object,
    ).toBeUndefined();
    // Even a distinct receipt cannot reopen an already sealed hour.
    await contribute(heatmapDb.db, first, 5);
    expect(heatmapDb.sqlite.prepare("SELECT n FROM hm_cell WHERE hour = ?").get(first)).toEqual({
      n: 4,
    });
    for (let through = first + 2; through <= first + 24; through++) {
      await runHeatmapMaintenance(env, at(through));
    }
    expect(heatmapDb.sqlite.prepare("SELECT COUNT(*) AS n FROM hm_object").get()).toEqual({ n: 0 });
    await contribute(heatmapDb.db, first + 24, 5);
    await contribute(heatmapDb.db, first + 25, 4);
    await runHeatmapMaintenance(env, at(first + 25));
    await runHeatmapMaintenance(env, at(first + 26));
    for (const window of ["current", "120d", "all"] as const) {
      const manifest = await readManifest(env, scene, window);
      const path = manifest.blocks[0].tileUrl.replace("{lod}/{tx}/{tz}", "0/-1/-1");
      const tile = await tileAt(env, path, at(first + 26));
      expect(gunzipSync(Buffer.from(tile!.object!.body)).readUInt32LE(8 + positionIndex * 4)).toBe(
        5,
      );
    }
  });

  it("excludes older activity from the 120-day window and scopes current to HEATMAP_VERSION_START", async () => {
    const { env, heatmapDb } = fixture();
    const hour = first + maxDetailHours;
    heatmapDb.sqlite
      .prepare("UPDATE hm_head SET published_through=?, generation=1 WHERE scene=?")
      .run(hour, scene);
    const index = positionIndex;
    const old = (await encodeTile(new Map([[index, 7n]])))!;
    await new D1HeatmapObjectStore(heatmapDb.db).putMany([
      {
        ...old,
        key: `${epoch}/${scene}/p/all/${hour}/0/-1/-1.hm`,
      },
    ]);
    await contribute(heatmapDb.db, hour, 5);
    await runHeatmapMaintenance(env, at(hour + 1));

    const recent = await readManifest(env, scene, "120d");
    const all = await readManifest(env, scene, "all");
    const defaultCurrent = await readManifest(env, scene, "current");
    expect(recent.from).toBe(new Date((first + 1) * hourMs).toISOString());
    expect(all.from).toBe(new Date(first * hourMs).toISOString());
    expect(defaultCurrent.from).toBe(new Date(first * hourMs).toISOString());
    const count = async (url: string) => {
      const tile = await tileAt(env, url.replace("{lod}/{tx}/{tz}", "0/-1/-1"), at(hour + 1));
      return gunzipSync(Buffer.from(tile!.object!.body)).readUInt32LE(8 + index * 4);
    };
    expect(await count(recent.blocks[0].tileUrl)).toBe(5);
    expect(await count(all.blocks[0].tileUrl)).toBe(12);
    expect(await count(defaultCurrent.blocks[0].tileUrl)).toBe(12);

    const versionEnv = {
      ...env,
      HEATMAP_VERSION_START: new Date((hour + 1) * hourMs).toISOString(),
    };
    await contribute(heatmapDb.db, hour + 1, 6);
    await runHeatmapMaintenance(versionEnv, at(hour + 2));
    const versioned = await readManifest(versionEnv, scene, "current");
    expect(versioned.from).toBe(new Date((hour + 1) * hourMs).toISOString());
    expect(await count(versioned.blocks[0].tileUrl)).toBe(6);
    expect(await count((await readManifest(versionEnv, scene, "120d")).blocks[0].tileUrl)).toBe(11);
    expect(await count((await readManifest(versionEnv, scene, "all")).blocks[0].tileUrl)).toBe(18);

    const futureEnv = {
      ...env,
      HEATMAP_VERSION_START: new Date((hour + 10) * hourMs).toISOString(),
    };
    await runHeatmapMaintenance(futureEnv, at(hour + 3));
    const future = await readManifest(futureEnv, scene, "current");
    expect(future.blocks).toEqual([]);
    expect(future.from).toBeNull();
    expect(future.to).toBeNull();
    expect(
      await tileAt(
        futureEnv,
        `/locator/heatmap/v1/${epoch}/${scene}/p/current/${hour + 3}/0/-1/-1.hm`,
        at(hour + 3),
      ),
    ).toBeUndefined();
  });

  it("resumes an interrupted page and a ready release, with the same digest and bytes as a clean run", async () => {
    const level = "map02_lv010";
    const clean = fixture(level);
    const crashed = fixture(level);
    for (const { heatmapDb } of [clean, crashed]) {
      for (const cx of [128, 384, 640]) {
        for (const cz of [255, 384, 640]) {
          await contribute(heatmapDb.db, first, 5, { scene: level, cx, cz });
        }
      }
    }
    const query = "SELECT digest, cursor, state FROM hm_release WHERE scene = ? AND hour = ?";
    for (let page = 0; page < 2; page++) {
      await runHeatmapMaintenance(clean.env, at(first + 1));
    }
    crashed.heatmapDb.hooks.beforeQuery = (sql) => {
      if (sql.includes("UPDATE hm_release SET state = ?")) {
        throw new Error("after object upload");
      }
    };
    await expect(runHeatmapMaintenance(crashed.env, at(first + 1))).rejects.toThrow(
      "after object upload",
    );
    expect(crashed.heatmapDb.sqlite.prepare("SELECT COUNT(*) AS n FROM hm_object").get()).toEqual({
      n: 32,
    });
    expect(
      await tileAt(
        crashed.env,
        `/locator/heatmap/v1/${epoch}/${level}/p/120d/${first + 1}/0/0/0.hm`,
        at(first + 1),
      ),
    ).toBeUndefined();
    crashed.heatmapDb.hooks.beforeQuery = (sql) => {
      if (sql.includes("UPDATE hm_head SET published_through")) {
        throw new Error("before head advancement");
      }
    };
    await runHeatmapMaintenance(crashed.env, at(first + 1));
    await expect(runHeatmapMaintenance(crashed.env, at(first + 1))).rejects.toThrow(
      "before head advancement",
    );
    expect(crashed.heatmapDb.sqlite.prepare(query).get(level, first)?.state).toBe("ready");
    expect((await readManifest(crashed.env, level, "120d")).publishedThrough).toBeNull();
    delete crashed.heatmapDb.hooks.beforeQuery;
    await Promise.all([
      runHeatmapMaintenance(crashed.env, at(first + 1)),
      runHeatmapMaintenance(crashed.env, at(first + 1)),
    ]);
    expect(crashed.heatmapDb.sqlite.prepare(query).get(level, first)).toEqual(
      clean.heatmapDb.sqlite.prepare(query).get(level, first),
    );
    const objects = "SELECT key, etag, hex(body) AS bytes FROM hm_object ORDER BY key";
    expect(crashed.heatmapDb.sqlite.prepare(objects).all()).toEqual(
      clean.heatmapDb.sqlite.prepare(objects).all(),
    );
    expect((await readManifest(crashed.env, level, "120d")).publishedThrough).toBe(
      new Date((first + 1) * hourMs).toISOString(),
    );
  });

  it("stores byte-identical representation metadata and content in D1 and R2", async () => {
    const { heatmapDb } = fixture();
    const d1 = new D1HeatmapObjectStore(heatmapDb.db);
    const memory = new Map<string, Pick<R2ObjectBody, "customMetadata" | "arrayBuffer">>();
    const bucket = {
      async put(key: string, body: ArrayBuffer, options: R2PutOptions) {
        memory.set(key, {
          customMetadata: options.customMetadata,
          arrayBuffer: async () => body.slice(0),
        });
      },
      async get(key: string) {
        return memory.get(key) ?? null;
      },
      async list({ prefix = "" }: R2ListOptions) {
        return {
          objects: [...memory.keys()]
            .filter((key) => key.startsWith(prefix))
            .map((key) => ({ key })),
          truncated: false,
        };
      },
    } as unknown as R2Bucket;
    const r2 = new R2HeatmapObjectStore(bucket);
    const key = `${epoch}/${scene}/p/120d/${first + 1}/0/-1/-1.hm`;
    const encoded = await encodeTile(new Map([[7, 5n]]));
    const object: HeatmapObject = { ...encoded!, key };
    await Promise.all([d1.putMany([object]), r2.putMany([object])]);
    const stored = await d1.getMany([key]);
    expect(stored.get(key)).toEqual(object);
    expect(memory.get(key)?.customMetadata).toEqual({
      etag: object.etag,
      encoding: object.encoding,
    });
    expect(await r2.getMany([key])).toEqual(stored);
    expect(await r2.list(`${epoch}/base01_lv001/`)).toEqual([key]);
    memory.get(key)!.customMetadata!.expiresAt = "1000";
    expect(await r2.getMany([key])).toEqual(stored);
  });

  it("retains receipts, cells, releases and objects through a 121-day publishing pause and recovery", async () => {
    const { env, heatmapDb } = fixture();
    const { db, sqlite } = heatmapDb;
    await contribute(db, first, 5);
    await contribute(db, first, 5); // Retry the same receipts before sealing.
    await runHeatmapMaintenance(env, at(first + 1));
    await contribute(db, first + 1, 5);
    const previous = `${epoch}/${scene}/p/all/${first + 1}/0/-1/-1.hm`;
    const path = `/locator/heatmap/v1/${previous}`;
    // Simulate a legacy object whose deletion deadline has already passed.
    sqlite.prepare("UPDATE hm_tile SET expires_at = 1000 WHERE key = ?").run(previous);

    const now = at(first + 121 * 24);
    await runHeatmapMaintenance({ ...env, HEATMAP_PUBLISH_ENABLED: "0" }, now);
    await contribute(db, first + 1, 6); // Even a new receipt cannot reopen the sealed hour.
    expect(sqlite.prepare("SELECT key, expires_at FROM hm_object ORDER BY key").all()).toEqual([
      { key: `${epoch}/${scene}/b/${first}/1/0/-1/-1.hm`, expires_at: null },
      { key: `${epoch}/${scene}/p/120d/${first + 1}/0/-1/-1.hm`, expires_at: null },
      { key: previous, expires_at: 1000 },
      { key: `${epoch}/${scene}/p/current/${first + 1}/0/-1/-1.hm`, expires_at: null },
    ]);
    expect(await tileAt(env, path, now)).toMatchObject({ object: { key: previous }, maxAge: 0 });

    await runHeatmapMaintenance(env, now);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM hm_seen").get()).toEqual({ n: 10 });
    expect(sqlite.prepare("SELECT hour, n FROM hm_cell ORDER BY hour").all()).toEqual([
      { hour: first, n: 5 },
      { hour: first + 1, n: 5 },
    ]);
    expect(sqlite.prepare("SELECT hour, state FROM hm_release ORDER BY hour").all()).toEqual([
      { hour: first, state: "published" },
      { hour: first + 1, state: "published" },
    ]);
    expect(await tileAt(env, path, now)).toBeUndefined();
    expect(sqlite.prepare("SELECT expires_at FROM hm_object WHERE key = ?").get(previous)).toEqual({
      expires_at: 1000,
    });
    const current = await readManifest(env, scene, "all");
    const currentPath = current.blocks[0].tileUrl.replace("{lod}/{tx}/{tz}", "0/-1/-1");
    const recovered = await tileAt(env, currentPath, now);
    const counts = gunzipSync(Buffer.from(recovered!.object!.body));
    expect(counts.readUInt32LE(8 + positionIndex * 4)).toBe(10);
  });
});

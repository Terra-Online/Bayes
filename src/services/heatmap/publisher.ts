import { getHeatmapConfig } from "@/lib/config";
import { sha256Hex } from "@/lib/crypto";
import { startHeatmapEpoch } from "@/repositories/heatmap/admission";
import {
  heatmapObjectStore,
  type HeatmapObject,
  type HeatmapObjectStore,
} from "@/repositories/heatmap/objectStore";
import {
  checkpointRelease,
  completeRelease,
  initializeHeads,
  leafCells,
  pendingHeads,
  prepareRelease,
  sealIngestedHours,
  type HeatmapHead,
} from "@/repositories/heatmap/publication";
import type { Bindings } from "@/types/app";

import {
  coverHours,
  heatmapSceneIds,
  maxBlockHours,
  maxDetailHours,
  sealableThrough,
  tileOf,
  tileSize,
  utcHour,
  type HourBlock,
} from "./contract";
import { tileFamilyPrefix, tileSuffix, type TileFamily } from "./objectKeys";
import { decodeTile, encodeTile, sumTiles, type TileCounts } from "./tile";

const headsPerRun = 8;
const tilesPerRun = 16;
const tilesPerCheckpoint = 8;

function blocksEndingAt(through: number, epochStart: number): HourBlock[] {
  const blocks: HourBlock[] = [];
  for (
    let hours = 1;
    hours <= maxBlockHours && through % hours === 0 && through - hours >= epochStart;
    hours *= 2
  ) {
    blocks.push({ start: through - hours, hours });
  }
  return blocks;
}

function publicationPlan(head: HeatmapHead, versionStartHour?: number) {
  const hour = head.published_through;
  const through = hour + 1;
  const versionStart =
    versionStartHour === undefined ? head.starts_at : Math.max(head.starts_at, versionStartHour);
  const prefix = (family: TileFamily) => tileFamilyPrefix(head.epoch, head.scene, family);
  const block = (interval: HourBlock) => prefix({ kind: "block", ...interval });
  const previousAll = prefix({ kind: "preset", window: "all", through: hour });
  const allPrefix = prefix({ kind: "preset", window: "all", through });
  const leaf = block({ start: hour, hours: 1 });
  const blocks = blocksEndingAt(through, head.starts_at).map((interval) => {
    const { start, hours } = interval;
    const half = hours / 2;
    return {
      prefix: block(interval),
      inputs:
        hours === 1
          ? []
          : [block({ start, hours: half }), block({ start: start + half, hours: half })],
    };
  });
  const rolling = {
    prefix: prefix({ kind: "preset", window: "120d", through }),
    inputs: coverHours(
      Math.max(head.starts_at, through - maxDetailHours),
      through,
      maxBlockHours,
    ).map(block),
  };
  const all = {
    prefix: allPrefix,
    inputs: head.generation > 0 ? [previousAll, leaf] : [leaf],
  };
  const outputs = [...blocks, rolling, all];
  if (versionStart < through) {
    outputs.push({
      prefix: prefix({ kind: "preset", window: "current", through }),
      inputs:
        versionStart === head.starts_at
          ? [allPrefix]
          : coverHours(versionStart, through, maxBlockHours).map(block),
    });
  }
  const local = new Set(outputs.map(({ prefix }) => prefix));
  const dependencies = new Set(
    outputs.flatMap(({ inputs }) => inputs).filter((input) => !local.has(input)),
  );
  return { outputs, dependencies, previousAll, leaf };
}

function toLeafTiles(rows: Awaited<ReturnType<typeof leafCells>>) {
  const tiles = new Map<string, Map<number, bigint>>();
  for (const { cx, cz, count } of rows) {
    const coordinates = tileOf(cx, cz);
    const suffix = tileSuffix(coordinates);
    let counts = tiles.get(suffix);
    if (!counts) {
      counts = new Map();
      tiles.set(suffix, counts);
    }
    counts.set(coordinates.lz * tileSize + coordinates.lx, BigInt(count));
  }
  return tiles;
}

async function writePage(
  store: HeatmapObjectStore,
  page: string[],
  plan: ReturnType<typeof publicationPlan>,
  tiles: ReadonlyMap<string, TileCounts>,
  digest: string,
): Promise<string> {
  const inputs = await store.getMany(
    page.flatMap((suffix) => Array.from(plan.dependencies, (dependency) => dependency + suffix)),
  );
  const objects: HeatmapObject[] = [];
  for (const suffix of page) {
    const counts = new Map<string, TileCounts>();
    const leaf = tiles.get(suffix);
    if (leaf) {
      counts.set(plan.leaf, leaf);
    }
    for (const dependency of plan.dependencies) {
      const input = inputs.get(dependency + suffix);
      if (input) {
        counts.set(dependency, decodeTile(input));
      }
    }
    const entries: [string, string][] = [];
    for (const output of plan.outputs) {
      const tile =
        output.prefix === plan.leaf ? leaf : sumTiles(output.inputs.map((key) => counts.get(key)));
      if (!tile?.size) {
        continue;
      }
      counts.set(output.prefix, tile);
      const body = await encodeTile(tile);
      if (body) {
        const key = output.prefix + suffix;
        objects.push({ key, ...body });
        entries.push([key, body.etag]);
      }
    }
    digest = await sha256Hex(JSON.stringify([digest, suffix, entries]));
  }
  await store.putMany(objects);
  return digest;
}

async function publishHead(
  db: D1Database,
  store: HeatmapObjectStore,
  head: HeatmapHead,
  now: string,
  limit: number,
  versionStartHour?: number,
): Promise<number> {
  const key = { epoch: head.epoch, scene: head.scene, hour: head.published_through };
  const progress = await prepareRelease(db, key, now);
  if (progress.state === "published") {
    return 0;
  }
  if (progress.state === "ready" && progress.digest) {
    await completeRelease(db, key, progress.digest, now);
    return 0;
  }
  const tiles = toLeafTiles(await leafCells(db, key, head.min_contributors));
  const plan = publicationPlan(head, versionStartHour);
  const previous = head.generation > 0 ? await store.list(plan.previousAll) : [];
  const suffixes = [
    ...new Set([...tiles.keys(), ...previous.map((name) => name.slice(plan.previousAll.length))]),
  ]
    .sort()
    .filter((name) => progress.cursor === null || name > progress.cursor);
  const page = suffixes.slice(0, limit);
  const lastPage = page.length === suffixes.length;
  const priorDigest =
    progress.digest ?? (await sha256Hex(JSON.stringify([key.epoch, key.scene, key.hour])));
  const digest = await writePage(store, page, plan, tiles, priorDigest);
  const checkpointed = await checkpointRelease(
    db,
    key,
    progress,
    {
      state: lastPage ? "ready" : "writing",
      cursor: page.at(-1) ?? progress.cursor,
      digest,
    },
    now,
  );
  if (lastPage && checkpointed) {
    await completeRelease(db, key, digest, now);
  }
  return page.length;
}

export async function runHeatmapMaintenance(env: Bindings, timestamp = Date.now()): Promise<void> {
  const db = env.HEATMAP_DB;
  if (!db) {
    return;
  }
  const config = getHeatmapConfig(env);
  const through = sealableThrough(timestamp, config.sealGraceMinutes);
  const now = new Date(timestamp).toISOString();
  const seal = sealIngestedHours(db, through, now);
  if (!config.publishEnabled) {
    await seal.run();
    return;
  }
  const currentHour = utcHour(timestamp);
  await db.batch([
    seal,
    startHeatmapEpoch(db, config.policyEpoch, currentHour, currentHour, config.minContributors),
    initializeHeads(db, heatmapSceneIds, now),
  ]);
  const store = heatmapObjectStore(db, env);
  let remaining = tilesPerRun;
  for (const head of await pendingHeads(db, through, headsPerRun)) {
    remaining -= await publishHead(
      db,
      store,
      head,
      now,
      Math.min(remaining, tilesPerCheckpoint),
      config.versionStartHour,
    );
    if (remaining === 0) {
      break;
    }
  }
}

import { getHeatmapConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { heatmapObjectStore } from "@/repositories/heatmap/objectStore";
import { readHead } from "@/repositories/heatmap/publication";
import type { Bindings } from "@/types/app";

import {
  cellSize,
  getHeatmapScene,
  gridVersion,
  heatmapLod,
  hourMs,
  maxDetailHours,
  tileSize,
  type HeatmapWindow,
} from "./contract";
import { heatmapUnavailable } from "./errors";
import { tileUrlTemplate, type parseTilePath } from "./objectKeys";

export const manifestCacheControl = "public, max-age=60, s-maxage=300";
const snapshotAccessHours = 48;

export function snapshotAccessUntil(through: number): number {
  return (through + snapshotAccessHours) * hourMs;
}

function isoHour(hour: number): string {
  return new Date(hour * hourMs).toISOString();
}

export async function readManifest(env: Bindings, id: string, window: HeatmapWindow) {
  const scene = getHeatmapScene(id);
  if (!scene) {
    throw new ApiError(422, "HEATMAP_RANGE_INVALID", "Select a supported heatmap scene.");
  }
  const db = env.HEATMAP_DB ?? heatmapUnavailable();
  const { policyEpoch, versionStartHour } = getHeatmapConfig(env);
  const head = await readHead(db, policyEpoch, scene.scene).catch(heatmapUnavailable);
  const base = {
    v: 1 as const,
    policyEpoch,
    gridVersion,
    scene: scene.scene,
    mapId: scene.mapId,
    levelId: scene.levelId,
    floor: scene.floor,
    cellSize,
    tileSize,
    lods: [heatmapLod] as (typeof heatmapLod)[],
  } as const;
  if (!head) {
    return { ...base, publishedThrough: null, detailFrom: null, from: null, to: null, blocks: [] };
  }

  const detailFrom = isoHour(Math.max(head.starts_at, head.published_through - maxDetailHours));
  const to = isoHour(head.published_through);
  const versionFromHour =
    versionStartHour === undefined ? head.starts_at : Math.max(head.starts_at, versionStartHour);
  if (window === "current" && versionFromHour >= head.published_through) {
    return { ...base, publishedThrough: to, detailFrom, from: null, to: null, blocks: [] };
  }
  const from = {
    all: isoHour(head.starts_at),
    current: isoHour(versionFromHour),
    "120d": detailFrom,
  }[window];
  const tileUrl = tileUrlTemplate(policyEpoch, scene.scene, {
    kind: "preset",
    window,
    through: head.published_through,
  });
  return { ...base, publishedThrough: to, detailFrom, from, to, blocks: [{ from, to, tileUrl }] };
}

export async function readPublicTile(
  env: Bindings,
  path: NonNullable<ReturnType<typeof parseTilePath>>,
  now?: number,
) {
  const db = env.HEATMAP_DB ?? heatmapUnavailable();
  const { policyEpoch, versionStartHour } = getHeatmapConfig(env);
  const { target } = path;
  if (
    target.window === "current" &&
    versionStartHour !== undefined &&
    target.through <= versionStartHour
  ) {
    return undefined;
  }
  const head = await readHead(db, path.epoch, path.scene).catch(heatmapUnavailable);
  if (!head || target.through <= head.starts_at || target.through > head.published_through) {
    return undefined;
  }
  // Superseded snapshots stay in storage. Their public lifetime starts at the published hour.
  const publicUntil = snapshotAccessUntil(target.through);
  const current = path.epoch === policyEpoch && target.through === head.published_through;
  if (!current && publicUntil <= (now ?? Date.now())) {
    return undefined;
  }
  const objects = await heatmapObjectStore(db, env).getMany([path.key]).catch(heatmapUnavailable);
  // Storage latency must not extend access or the downstream cache lifetime.
  const checkedAt = now ?? Date.now();
  if (!current && publicUntil <= checkedAt) {
    return undefined;
  }
  return {
    object: objects.get(path.key),
    maxAge: Math.max(0, Math.min(86_400, Math.floor((publicUntil - checkedAt) / 1000))),
  };
}

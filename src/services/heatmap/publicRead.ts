import { getHeatmapConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { heatmapObjectStore } from "@/repositories/heatmap/objectStore";
import { readDays, readHead, type HeatmapHead } from "@/repositories/heatmap/publication";
import type { Bindings } from "@/types/app";

import {
  cellSize,
  coverHours,
  getHeatmapScene,
  gridVersion,
  heatmapLod,
  hourMs,
  hoursPerDay,
  presetHours,
  tileSize,
  utcDay,
  utcHour,
  type HeatmapWindow,
} from "./contract";
import { heatmapUnavailable } from "./errors";
import { presetRetentionHours, tileUrlTemplate, type parseTilePath } from "./objectKeys";

export const manifestCacheControl = "public, max-age=60, s-maxage=300";
export const maxCalendarDays = 91;

export type HeatmapRange = { from: number; to: number };
export type ManifestSelection = { window: HeatmapWindow } | HeatmapRange;

function isoHour(hour: number): string {
  return new Date(hour * hourMs).toISOString();
}

function isoDay(day: number): string {
  return isoHour(day * hoursPerDay).slice(0, 10);
}

export function parseUtcHour(text: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):00(?::00(?:\.000)?)?Z$/.test(text)) {
    return undefined;
  }
  const hour = Date.parse(text) / hourMs;
  return Number.isSafeInteger(hour) && isoHour(hour).slice(0, 13) === text.slice(0, 13)
    ? hour
    : undefined;
}

export function parseUtcDay(text: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return undefined;
  }
  const day = Date.parse(text) / (hoursPerDay * hourMs);
  return Number.isSafeInteger(day) && isoDay(day) === text ? day : undefined;
}

function earliestDetail(head: HeatmapHead, earliest: number): number {
  return Math.min(head.published_through, Math.max(head.starts_at, earliest));
}

function invalidRange(details: {
  publishedThrough: string | null;
  detailFrom: string | null;
}): never {
  throw new ApiError(
    422,
    "HEATMAP_RANGE_INVALID",
    "Select a heatmap scene and a valid published UTC range.",
    details,
  );
}

export async function readManifest(
  env: Bindings,
  id: string,
  selection: ManifestSelection | undefined,
  now: number,
) {
  const scene = getHeatmapScene(id);
  if (!scene) {
    invalidRange({ publishedThrough: null, detailFrom: null });
  }
  const db = env.HEATMAP_DB ?? heatmapUnavailable();
  const { policyEpoch, detailRetentionDays } = getHeatmapConfig(env);
  const head = await readHead(db, policyEpoch, scene.scene).catch(heatmapUnavailable);
  const through = head?.published_through;
  const detail = head && earliestDetail(head, utcHour(now) - detailRetentionDays * hoursPerDay);
  const bounds = {
    publishedThrough: through === undefined ? null : isoHour(through),
    detailFrom: detail == null ? null : isoHour(detail),
  };
  if (!selection) {
    invalidRange(bounds);
  }
  const daysUrl = `/locator/heatmap/days?scene=${scene.scene}`;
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
    ...bounds,
    daysUrl,
  } as const;
  if ("window" in selection) {
    if (!head) {
      return { ...base, from: null, to: null, blocks: [] };
    }
    const { window } = selection;
    const end = head.published_through;
    const start =
      window === "all" ? head.starts_at : Math.max(head.starts_at, end - presetHours[window]);
    const from = isoHour(start);
    const to = isoHour(end);
    const tileUrl = tileUrlTemplate(policyEpoch, scene.scene, {
      kind: "preset",
      window,
      through: end,
    });
    return { ...base, from, to, blocks: [{ from, to, tileUrl }] };
  }
  const { from, to } = selection;
  if (detail == null || through === undefined || from < detail || from >= to || to > through) {
    invalidRange(bounds);
  }
  return {
    ...base,
    from: isoHour(from),
    to: isoHour(to),
    blocks: coverHours(from, to).map((block) => ({
      from: isoHour(block.start),
      to: isoHour(block.start + block.hours),
      tileUrl: tileUrlTemplate(policyEpoch, scene.scene, { kind: "block", ...block }),
    })),
  };
}

export async function readCalendar(
  env: Bindings,
  scene: string,
  range: HeatmapRange | undefined,
  now: number,
) {
  if (
    !getHeatmapScene(scene) ||
    !range ||
    range.from >= range.to ||
    range.to - range.from > maxCalendarDays
  ) {
    throw new ApiError(
      422,
      "HEATMAP_DAYS_INVALID",
      "Select a scene and up to 91 consecutive UTC dates.",
    );
  }
  const db = env.HEATMAP_DB ?? heatmapUnavailable();
  const { policyEpoch, detailRetentionDays } = getHeatmapConfig(env);
  const firstHour = utcHour(now) - hoursPerDay * detailRetentionDays;
  const oldestDay = utcDay(firstHour);
  const rows = await readDays(db, policyEpoch, scene, range.from, range.to, {
    day: oldestDay,
    firstHour,
    endHour: (oldestDay + 1) * hoursPerDay,
  }).catch(heatmapUnavailable);
  const byDay = new Map(rows.map((row) => [row.day, row]));
  return {
    v: 1 as const,
    policyEpoch,
    scene,
    from: isoDay(range.from),
    to: isoDay(range.to),
    days: Array.from({ length: range.to - range.from }, (_, index) => {
      const day = range.from + index;
      const row = byDay.get(day);
      return {
        date: isoDay(day),
        releasedCount: row?.released_count ?? null,
        publishedHours: row?.published_hours ?? 0,
        complete: row?.published_hours === hoursPerDay,
      };
    }),
  };
}

export async function readPublicTile(
  env: Bindings,
  path: NonNullable<ReturnType<typeof parseTilePath>>,
  now: number,
) {
  const db = env.HEATMAP_DB ?? heatmapUnavailable();
  const { policyEpoch, detailRetentionDays } = getHeatmapConfig(env);
  const { target } = path;
  const head = await readHead(db, path.epoch, path.scene).catch(heatmapUnavailable);
  if (!head) {
    return undefined;
  }
  const detailHours = detailRetentionDays * hoursPerDay;
  let expiresAt: number;
  if (target.kind === "block") {
    if (
      target.start < earliestDetail(head, utcHour(now) - detailHours) ||
      target.start + target.hours > head.published_through ||
      target.hours > detailHours
    ) {
      return undefined;
    }
    expiresAt = (target.start + detailHours + 1) * hourMs;
  } else {
    if (target.through <= head.starts_at || target.through > head.published_through) {
      return undefined;
    }
    expiresAt = (target.through + presetRetentionHours) * hourMs;
    if (
      expiresAt <= now &&
      (path.epoch !== policyEpoch || target.through !== head.published_through)
    ) {
      return undefined;
    }
  }
  const objects = await heatmapObjectStore(db, env).getMany([path.key]).catch(heatmapUnavailable);
  const object = objects.get(path.key);
  return {
    object,
    maxAge: Math.max(
      0,
      Math.min(
        86_400,
        Math.floor((Math.min(expiresAt, object?.expiresAt ?? expiresAt) - now) / 1000),
      ),
    ),
  };
}

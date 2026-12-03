import { z } from "zod";

import {
  cellSize,
  gridVersion,
  heatmapLod,
  hoursPerDay,
  tileSize,
  windows,
} from "@/services/heatmap/contract";
import { maxCalendarDays } from "@/services/heatmap/publicRead";

const scene = z
  .string()
  .min(1)
  .max(64)
  .describe("Frozen scene ID, with a .f<tier> suffix for nonzero floors.");
const day = z.iso.date();
const hour = z.string().describe("Whole UTC hour, for example 2026-12-03T08:00:00.000Z.");

export const manifestQuery = z.object({
  scene,
  window: z.enum(windows).optional(),
  from: hour.optional(),
  to: hour.optional(),
});

export const heatmapDaysQuery = z.object({ scene, from: day, to: day });

export const heatmapManifest = z.object({
  v: z.literal(1),
  policyEpoch: z.string(),
  gridVersion: z.literal(gridVersion),
  scene,
  mapId: z.string(),
  levelId: z.string(),
  floor: z.number().int(),
  cellSize: z.literal(cellSize),
  from: z.iso.datetime().nullable(),
  to: z.iso.datetime().nullable(),
  publishedThrough: z.iso.datetime().nullable().describe("Exclusive end of released hours."),
  detailFrom: z.iso.datetime().nullable(),
  tileSize: z.literal(tileSize),
  lods: z.array(z.literal(heatmapLod)),
  blocks: z
    .array(z.object({ from: z.iso.datetime(), to: z.iso.datetime(), tileUrl: z.string() }))
    .max(24),
  daysUrl: z.string().describe("Append inclusive from and exclusive to UTC dates."),
});

export const heatmapDays = z.object({
  v: z.literal(1),
  policyEpoch: z.string(),
  scene,
  from: day,
  to: day,
  days: z
    .array(
      z.object({
        date: day,
        releasedCount: z.number().int().nonnegative().nullable(),
        publishedHours: z.number().int().min(0).max(hoursPerDay),
        complete: z.boolean(),
      }),
    )
    .max(maxCalendarDays),
});

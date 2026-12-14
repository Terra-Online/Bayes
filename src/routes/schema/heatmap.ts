import { z } from "zod";

import { cellSize, gridVersion, heatmapLod, tileSize, windows } from "@/services/heatmap/contract";

const scene = z
  .string()
  .min(1)
  .max(64)
  .describe("Frozen scene ID, with a .f<tier> suffix for nonzero floors.");
export const manifestQuery = z.strictObject({
  scene,
  window: z.enum(windows).default("current"),
});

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
    .max(1),
});

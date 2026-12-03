import { heatmapEpochPattern } from "@/lib/config";

import { getHeatmapScene, heatmapLod, tileInScene, windows } from "./contract";
import type { HeatmapWindow, HourBlock, TileCoordinate } from "./contract";

export const tileRoutePrefix = "/locator/heatmap/v1/";
export const presetRetentionHours = 48;

export type TileFamily =
  | ({ kind: "block" } & HourBlock)
  | { kind: "preset"; window: HeatmapWindow; through: number };

export function tileFamilyPrefix(
  epoch: string,
  scene: string,
  family: TileFamily,
  lod: number | "{lod}" = heatmapLod,
): string {
  const path =
    family.kind === "block"
      ? `b/${family.start}/${family.hours}`
      : `p/${family.window}/${family.through}`;
  return `${epoch}/${scene}/${path}/${lod}/`;
}

export function tileUrlTemplate(epoch: string, scene: string, family: TileFamily): string {
  return tileRoutePrefix + tileFamilyPrefix(epoch, scene, family, "{lod}") + "{tx}/{tz}.hm";
}

export function tileSuffix({ tx, tz }: TileCoordinate): string {
  return `${tx}/${tz}.hm`;
}

const unsignedInteger = /^(0|[1-9]\d{0,7})$/;
const tileIndex = /^(0|-?[1-9]\d{0,3})$/;

export function parseTilePath(pathname: string) {
  if (!pathname.startsWith(tileRoutePrefix) || pathname.length > 180) {
    return undefined;
  }
  const key = pathname.slice(tileRoutePrefix.length);
  const parts = key.split("/");
  if (parts.length !== 8) {
    return undefined;
  }
  const [epoch, scene, kind, arg1, arg2, lod, x, file] = parts;
  const z = file.endsWith(".hm") ? file.slice(0, -3) : "";
  const entry = getHeatmapScene(scene);
  if (
    !entry ||
    !heatmapEpochPattern.test(epoch) ||
    lod !== String(heatmapLod) ||
    !tileIndex.test(x) ||
    !tileIndex.test(z) ||
    !tileInScene(entry, { tx: Number(x), tz: Number(z) }) ||
    !unsignedInteger.test(arg2)
  ) {
    return undefined;
  }
  if (kind === "b" && unsignedInteger.test(arg1)) {
    const start = Number(arg1);
    const hours = Number(arg2);
    if (hours > 0 && (hours & (hours - 1)) === 0 && start % hours === 0) {
      return { epoch, scene, key, target: { kind: "block", start, hours } satisfies TileFamily };
    }
  }
  const window = windows.find((preset) => preset === arg1);
  if (kind === "p" && window) {
    return {
      epoch,
      scene,
      key,
      target: { kind: "preset", window, through: Number(arg2) } satisfies TileFamily,
    };
  }
  return undefined;
}

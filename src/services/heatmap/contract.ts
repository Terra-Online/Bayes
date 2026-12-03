import type { EndfieldPositionData } from "@/services/official/client/types";

import registry from "./sceneRegistry.v1.json";

export const gridVersion = 1;
export const cellSize = 16;
export const tileSize = 32;
export const heatmapLod = 0;
export const hourMs = 3_600_000;
export const hoursPerDay = 24;
export const maxDetailHours = 90 * hoursPerDay;
export const windows = ["24h", "7d", "30d", "all"] as const;
export type HeatmapWindow = (typeof windows)[number];
export const presetHours: Record<Exclude<HeatmapWindow, "all">, number> = {
  "24h": 24,
  "7d": 7 * hoursPerDay,
  "30d": 30 * hoursPerDay,
};

type Vector = [number, number, number];
type Point = [number, number];
type Footprint = readonly Point[];
type FloorShape = { center: Vector; axes: Point[] } & (
  | { kind: "box"; half: Vector }
  | { kind: "sphere"; radius: number }
  | { kind: "polygon"; halfHeight: number; ring: Footprint }
);
type SourceShape = [1 | 2 | 3, Vector, Vector, Vector, (number | Footprint)?];
type Level = {
  mapId: string;
  subregion: string;
  bounds: [minX: number, minZ: number, maxX: number, maxZ: number];
  floors: [number, FloorShape[]][];
};

export type HeatmapScene = Omit<Level, "floors"> & {
  scene: string;
  levelId: string;
  floor: number;
};
export type HeatmapCell = { scene: string; cx: number; cz: number };
export type CellObservation = { cell: HeatmapCell; inside: boolean };
export type TileCoordinate = { tx: number; tz: number };
export type HourBlock = { start: number; hours: number };

// Source-authored floor volumes use the same inverse Unity ZXY rotation as Atlos Layers.
function floorShape([kind, center, degrees, size, outline]: SourceShape): FloorShape {
  const [pitch, yaw, roll] = degrees.map((value) => (value * Math.PI) / 180);
  const axes = [yaw, pitch, roll].map((angle): Point => [Math.cos(angle), Math.sin(angle)]);
  if (kind === 2) {
    return { kind: "sphere", center, radius: outline as number, axes };
  }
  if (kind === 3) {
    return {
      kind: "polygon",
      center,
      halfHeight: Math.abs(size[1]) / 2,
      ring: outline as Footprint,
      axes,
    };
  }
  return { kind: "box", center, half: size.map((value) => Math.abs(value) / 2) as Vector, axes };
}

// V1 freezes Atlos's region/subregion bounds and the floor volume order of its Layers generator.
const levels = new Map<string, Level>(
  Object.entries(registry.levels).map(([levelId, source]) => [
    levelId,
    {
      mapId: source.mapId,
      subregion: source.subregion,
      bounds: source.bounds as Level["bounds"],
      floors: (source.floors as [number, SourceShape[]][]).map(([floor, shapes]) => [
        floor,
        shapes.map(floorShape),
      ]),
    },
  ]),
);

const outdoor = new Map(Object.entries(registry.outdoor));

function sceneId(levelId: string, floor: number): string {
  return floor === 0 ? levelId : `${levelId}.f${floor}`;
}

const scenes = new Map<string, HeatmapScene>();
for (const [levelId, { mapId, bounds, subregion, floors }] of levels) {
  for (const floor of new Set([0, ...floors.map(([number]) => number)])) {
    const scene = sceneId(levelId, floor);
    scenes.set(scene, { scene, mapId, levelId, floor, bounds, subregion });
  }
}

export const heatmapSceneIds: readonly string[] = Array.from(scenes.keys()).sort();

export function getHeatmapScene(scene: string): HeatmapScene | undefined {
  return scenes.get(scene);
}

function ringContains(ring: Footprint, x: number, z: number, edgeTolerance = 0): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[j];
    const [bx, bz] = ring[i];
    const cross = (x - ax) * (bz - az) - (z - az) * (bx - ax);
    if (
      Math.abs(cross) <= 1e-7 &&
      x >= Math.min(ax, bx) - edgeTolerance &&
      x <= Math.max(ax, bx) + edgeTolerance &&
      z >= Math.min(az, bz) - edgeTolerance &&
      z <= Math.max(az, bz) + edgeTolerance
    ) {
      return true;
    }
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) {
      inside = !inside;
    }
  }
  return inside;
}

function containsFloor(shape: FloorShape, pos: EndfieldPositionData["pos"]): boolean {
  let x = pos.x - shape.center[0];
  let y = pos.y - shape.center[1];
  let z = pos.z - shape.center[2];
  if (shape.kind === "sphere") {
    return Math.hypot(x, y, z) <= shape.radius;
  }
  const [[cy, sy], [cp, sp], [cr, sr]] = shape.axes;
  [x, z] = [x * cy - z * sy, x * sy + z * cy];
  [y, z] = [y * cp + z * sp, -y * sp + z * cp];
  [x, y] = [x * cr + y * sr, -x * sr + y * cr];
  if (shape.kind === "box") {
    const [hx, hy, hz] = shape.half;
    return Math.abs(x) <= hx && Math.abs(y) <= hy && Math.abs(z) <= hz;
  }
  return Math.abs(y) <= shape.halfHeight && ringContains(shape.ring, x, z);
}

function clearance(ring: Footprint, x: number, z: number): number {
  let nearest = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[j];
    const [bx, bz] = ring[i];
    const dx = bx - ax;
    const dz = bz - az;
    const length = dx * dx + dz * dz;
    const t = length ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / length)) : 0;
    nearest = Math.min(nearest, (x - ax - t * dx) ** 2 + (z - az - t * dz) ** 2);
  }
  return nearest;
}

function outdoorLevel(id: string, x: number, z: number): string | undefined {
  const region = outdoor.get(id as keyof typeof registry.outdoor);
  if (!region) {
    return undefined;
  }
  const [sx, sz, ox, oz] = region.transform;
  const scale = 2 ** region.zoom;
  const px = (x * sx + ox) * scale;
  const pz = -(z * sz + oz) * scale;
  const candidates = Object.entries(region.areas)
    .map(([levelId, polygon]) => ({ levelId, polygon: polygon as Point[] }))
    .filter(({ polygon }) => ringContains(polygon, px, pz, 1e-7))
    .map(({ levelId, polygon }) => ({
      levelId,
      subregion: levels.get(levelId)!.subregion,
      distance: clearance(polygon, px, pz),
    }));
  // Atlos resolves overlapping polygons by clearance, then the authored subregion ID.
  const ranked = candidates.map((candidate) => {
    let wins = 0;
    let margin = 0;
    for (const peer of candidates) {
      const delta = candidate.distance - peer.distance;
      if (Math.abs(delta) > 1e-9) {
        wins += Number(delta > 0);
        margin += delta;
      }
    }
    return { ...candidate, wins, margin };
  });
  const winner = ranked.sort(
    (a, b) =>
      b.wins - a.wins ||
      b.margin - a.margin ||
      b.distance - a.distance ||
      a.subregion.localeCompare(b.subregion),
  )[0];
  return winner && levels.get(winner.levelId)?.mapId === id ? winner.levelId : undefined;
}

function resolveLevel(position: EndfieldPositionData): string | undefined {
  const map = position.mapId.trim().toLowerCase();
  const level = position.levelId.trim().toLowerCase();
  const exact = levels.has(level) ? level : map;
  const defined = levels.get(exact);
  if (defined) {
    const alias = (id: string) =>
      !id ||
      id === exact ||
      id === defined.mapId ||
      (defined.mapId.startsWith("indie_") && id === "map02");
    return alias(map) && alias(level) ? exact : undefined;
  }
  const family = level || map;
  if (map && level && map !== level) {
    return undefined;
  }
  if (family === "base01") {
    return "base01_lv001";
  }
  if (family === "dung01") {
    return "dung01_wrdg001";
  }
  return outdoorLevel(family, position.pos.x, position.pos.z);
}

export function cellObservation(position: EndfieldPositionData): CellObservation | undefined {
  const { x, y, z } = position.pos;
  if (position.isOnline !== true || ![x, y, z].every(Number.isFinite)) {
    return undefined;
  }
  const levelId = resolveLevel(position);
  const level = levelId && levels.get(levelId);
  if (!levelId || !level) {
    return undefined;
  }
  const [minX, minZ, maxX, maxZ] = level.bounds;
  if (x < minX || x > maxX || z < minZ || z > maxZ) {
    return undefined;
  }
  const floor =
    level.floors.find(([, shapes]) =>
      shapes.some((shape) => containsFloor(shape, position.pos)),
    )?.[0] ?? 0;
  const cx = Math.floor(x / cellSize);
  const cz = Math.floor(z / cellSize);
  const offsetX = x - cx * cellSize;
  const offsetZ = z - cz * cellSize;
  return {
    cell: { scene: sceneId(levelId, floor), cx, cz },
    inside: Math.min(offsetX, cellSize - offsetX, offsetZ, cellSize - offsetZ) >= 3,
  };
}

export function tileOf(cx: number, cz: number): TileCoordinate & { lx: number; lz: number } {
  return {
    tx: Math.floor(cx / tileSize),
    tz: Math.floor(cz / tileSize),
    lx: ((cx % tileSize) + tileSize) % tileSize,
    lz: ((cz % tileSize) + tileSize) % tileSize,
  };
}

export function tileInScene(scene: HeatmapScene, { tx, tz }: TileCoordinate): boolean {
  const [minX, minZ, maxX, maxZ] = scene.bounds;
  const width = cellSize * tileSize;
  return (
    tx >= Math.floor(minX / width) &&
    tx <= Math.floor(maxX / width) &&
    tz >= Math.floor(minZ / width) &&
    tz <= Math.floor(maxZ / width)
  );
}

export function utcHour(timestamp: number): number {
  return Math.floor(timestamp / hourMs);
}

export function utcDay(hour: number): number {
  return Math.floor(hour / hoursPerDay);
}

export function sealableThrough(timestamp: number, graceMinutes: number): number {
  return utcHour(timestamp - graceMinutes * 60_000);
}

/** Minimal cover by epoch-aligned dyadic intervals inside a half-open hour range. */
export function coverHours(from: number, to: number): HourBlock[] {
  const blocks: HourBlock[] = [];
  for (let start = from; start < to;) {
    let hours = 1;
    while (start % (hours * 2) === 0 && start + hours * 2 <= to) {
      hours *= 2;
    }
    blocks.push({ start, hours });
    start += hours;
  }
  return blocks;
}

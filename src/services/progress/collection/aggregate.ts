import { Buffer } from "node:buffer";

import type { CollectionAccount } from "@/repositories/progressCollection";
import {
  checksumProgressBitmap,
  expectedBitmapBytes,
  getBitmapBit,
} from "@/services/progress/bitmap";

export const DAY_MS = 86_400_000;
export const PUBLIC_COHORT = "region-family-v1";
export const MAX_HALF_WIDTH = 0.03;
const Z95 = 1.959963984540054;
// The smallest possible Wilson half-width at fixed n occurs at 0 or n marks.
// Keep the wire floor for existing clients. It never replaces the pointwise test.
export const MIN_ELIGIBLE = Math.ceil(Z95 ** 2 * (0.5 / MAX_HALF_WIDTH - 1));
const standardCrates = new Set(["crate_i", "crate_ii", "crate_iii"]);

export function publishable(marked: number, eligible: number) {
  if (eligible < MIN_ELIGIBLE) {
    return false;
  }
  const variance = marked * (1 - marked / eligible);
  return (Z95 * Math.sqrt(variance + Z95 ** 2 / 4)) / (eligible + Z95 ** 2) <= MAX_HALF_WIDTH;
}
export type CollectionGroup = {
  region: string;
  subregion: string;
  category: string;
  kind: string;
  pointIds: string[];
};
export type Counts = { marked: number[]; eligible: number[] };
export type Cohorts = { all: Counts; recent: Counts; peers: Counts; regional: Counts };

export function collectionIndex(groups: CollectionGroup[]) {
  const ids: string[] = [];
  const bandIndex = new Map<string, number>();
  const bands: number[] = [];
  const familyIndex = new Map<string, number>();
  const families: number[] = [];
  for (const group of groups) {
    if (
      !group.region ||
      !group.subregion ||
      !group.kind ||
      !["collection", "archives", "exploration"].includes(group.category)
    ) {
      throw new Error("Invalid collection catalog group");
    }
    const key = group.subregion + "/" + group.category;
    const kind = standardCrates.has(group.kind) ? "standard_crates" : group.kind;
    const family = group.region + "/" + group.category + "/" + kind;
    if (!familyIndex.has(family)) {
      familyIndex.set(family, familyIndex.size);
    }
    if (!bandIndex.has(key)) {
      bandIndex.set(key, bandIndex.size);
    }
    for (const id of group.pointIds) {
      ids.push(id);
      bands.push(bandIndex.get(key)!);
      families.push(familyIndex.get(family)!);
    }
  }
  if (!ids.length || ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    throw new Error("Invalid collection catalog IDs");
  }
  return { ids, bands, bandCount: bandIndex.size, families, familyCount: familyIndex.size };
}

export function projectCollection(ids: string[], source: string[]) {
  const positions = new Map(source.map((id, i) => [id, i]));
  return Int32Array.from(ids, (id) => positions.get(id) ?? -1);
}

export async function checkedBitmap(row: CollectionAccount, size: number) {
  const bytes = Buffer.from(row.marker, "base64");
  const padding = size % 8;
  if (
    row.bits !== 1 ||
    row.format !== 1 ||
    row.size !== size ||
    bytes.length !== expectedBitmapBytes(size, 1) ||
    bytes.toString("base64") !== row.marker ||
    (padding && bytes[bytes.length - 1] >> padding) ||
    (await checksumProgressBitmap(bytes, {
      markerIndexHash: row.hash,
      pointCount: size,
      formatVersion: 1,
      bitsPerPoint: 1,
    })) !== row.checksum
  ) {
    throw new Error("Inconsistent collection source bitmap");
  }
  return bytes;
}

export function createCollectionAccumulator(groups: CollectionGroup[], asOf: number) {
  const { ids, bands, bandCount, families, familyCount } = collectionIndex(groups);
  const empty = () => Array<number>(ids.length).fill(0);
  const counts = (): Counts => ({ marked: empty(), eligible: empty() });
  const cohorts: Cohorts = { all: counts(), recent: counts(), peers: counts(), regional: counts() };
  const { all, recent, peers, regional } = cohorts;
  const selected = new Uint8Array(ids.length);
  const totals = new Uint32Array(bandCount);
  const familyTotals = new Uint32Array(familyCount);
  const segments = { empty: 0, archivesOnly: 0, otherOnly: 0, mixed: 0 };
  const archives = groups.flatMap((g) => g.pointIds.map(() => g.category === "archives"));
  let accounts = 0,
    recentAccounts = 0;
  function observe(projection: Int32Array, bytes: Uint8Array, lastAt: number | null) {
    const active = lastAt !== null && lastAt >= asOf - 30 * DAY_MS && lastAt <= asOf;
    accounts++;
    if (active) {
      recentAccounts++;
    }
    totals.fill(0);
    familyTotals.fill(0);
    let hasArchive = false,
      hasOther = false;
    for (let i = 0; i < ids.length; i++) {
      const index = projection[i];
      if (index < 0) {
        continue;
      }
      const marked = Number(getBitmapBit(bytes, index));
      selected[i] = marked;
      all.eligible[i]++;
      all.marked[i] += marked;
      if (active) {
        recent.eligible[i]++;
        recent.marked[i] += marked;
      }
      if (marked) {
        totals[bands[i]]++;
        familyTotals[families[i]]++;
        if (archives[i]) {
          hasArchive = true;
        } else {
          hasOther = true;
        }
      }
    }
    if (hasArchive) {
      if (hasOther) {
        segments.mixed++;
      } else {
        segments.archivesOnly++;
      }
    } else if (hasOther) {
      segments.otherOnly++;
    } else {
      segments.empty++;
    }
    // Subtract the target before testing either cohort. A lone mark is
    // evidence for its siblings but never for its own denominator.
    for (let i = 0; i < ids.length; i++) {
      if (projection[i] < 0) {
        continue;
      }
      if (familyTotals[families[i]] > selected[i]) {
        regional.eligible[i]++;
        regional.marked[i] += selected[i];
      }
      if (totals[bands[i]] - selected[i] >= 3) {
        peers.eligible[i]++;
        peers.marked[i] += selected[i];
      }
    }
  }
  function finish() {
    const points: [string, number, number][] = [];
    for (let i = 0; i < ids.length; i++) {
      for (const cohort of [all, recent, peers, regional]) {
        if (
          cohort.marked[i] > cohort.eligible[i] ||
          cohort.eligible[i] > all.eligible[i] ||
          all.eligible[i] > accounts
        ) {
          throw new Error("Inconsistent collection denominator");
        }
      }
      if (publishable(regional.marked[i], regional.eligible[i])) {
        points.push([ids[i], regional.marked[i], regional.eligible[i]]);
      }
    }
    return { accounts, recentAccounts, segments, cohorts, points };
  }
  return { ids, observe, finish };
}

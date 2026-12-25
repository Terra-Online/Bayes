import { Buffer } from "node:buffer";

import type { CollectionAccount } from "@/repositories/progressCollection";
import {
  checksumProgressBitmap,
  expectedBitmapBytes,
  getBitmapBit,
} from "@/services/progress/bitmap";

export const DAY_MS = 86_400_000;
export const MIN_ELIGIBLE = 2401;
export type CollectionGroup = {
  subregion: string;
  category: string;
  kind: string;
  pointIds: string[];
};
export type Counts = { marked: number[]; eligible: number[] };
export type Cohorts = { all: Counts; recent: Counts; peers: Counts };

export function collectionIndex(groups: CollectionGroup[]) {
  const ids: string[] = [];
  const bandIndex = new Map<string, number>();
  const bands: number[] = [];
  for (const group of groups) {
    if (
      !group.subregion ||
      !group.kind ||
      !["collection", "archives", "exploration"].includes(group.category)
    ) {
      throw new Error("Invalid collection catalog group");
    }
    const key = group.subregion + "/" + group.category;
    if (!bandIndex.has(key)) {
      bandIndex.set(key, bandIndex.size);
    }
    for (const id of group.pointIds) {
      ids.push(id);
      bands.push(bandIndex.get(key)!);
    }
  }
  if (!ids.length || ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    throw new Error("Invalid collection catalog IDs");
  }
  return { ids, bands, bandCount: bandIndex.size };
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
  const { ids, bands, bandCount } = collectionIndex(groups);
  const empty = () => Array<number>(ids.length).fill(0);
  const counts = (): Counts => ({ marked: empty(), eligible: empty() });
  const cohorts: Cohorts = { all: counts(), recent: counts(), peers: counts() };
  const { all, recent, peers } = cohorts;
  const selected = new Uint8Array(ids.length);
  const totals = new Uint32Array(bandCount);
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
    // Conditioning on three OTHER marks avoids admitting a user because
    // they happened to mark the target itself. Internal diagnostic only.
    for (let i = 0; i < ids.length; i++) {
      if (projection[i] >= 0 && totals[bands[i]] - selected[i] >= 3) {
        peers.eligible[i]++;
        peers.marked[i] += selected[i];
      }
    }
  }
  function finish() {
    const points: [string, number, number][] = [];
    for (let i = 0; i < ids.length; i++) {
      for (const cohort of [all, recent, peers]) {
        if (
          cohort.marked[i] > cohort.eligible[i] ||
          cohort.eligible[i] > all.eligible[i] ||
          all.eligible[i] > accounts
        ) {
          throw new Error("Inconsistent collection denominator");
        }
      }
      if (all.eligible[i] >= MIN_ELIGIBLE) {
        points.push([ids[i], all.marked[i], all.eligible[i]]);
      }
    }
    return { accounts, recentAccounts, segments, cohorts, points };
  }
  return { ids, observe, finish };
}

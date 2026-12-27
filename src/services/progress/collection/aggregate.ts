import { Buffer } from "node:buffer";

import type { CollectionAccount } from "@/repositories/progressCollection";
import {
  createProgressBitmapChecksum,
  expectedBitmapBytes,
  getBitmapBit,
} from "@/services/progress/bitmap";
import { indexManifestIds } from "@/services/progress/manifestIndex";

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

export function projectCollection(
  ids: readonly string[],
  source: readonly string[] | ReadonlyMap<string, number>,
) {
  const positions = "get" in source ? source : indexManifestIds(source);
  const projection = new Int32Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    projection[i] = positions.get(ids[i]) ?? -1;
  }
  return projection;
}

export function createCollectionBitmapReader(hash: string, size: number) {
  const checksum = createProgressBitmapChecksum({
    markerIndexHash: hash,
    pointCount: size,
    formatVersion: 1,
    bitsPerPoint: 1,
  });
  const padding = size % 8;
  const length = expectedBitmapBytes(size, 1);
  return async (row: Omit<CollectionAccount, "marker">, marker: string) => {
    const bytes = Buffer.from(marker, "base64");
    if (
      row.hash !== hash ||
      row.bits !== 1 ||
      row.format !== 1 ||
      row.size !== size ||
      bytes.length !== length ||
      bytes.toString("base64") !== marker ||
      (padding && bytes[bytes.length - 1] >> padding) ||
      (await checksum(bytes)) !== row.checksum
    ) {
      throw new Error("Inconsistent collection source bitmap");
    }
    return bytes;
  };
}

export function createCollectionAccumulator(groups: CollectionGroup[], asOf: number) {
  const { ids, bands, bandCount, families, familyCount } = collectionIndex(groups);
  const empty = () => Array<number>(ids.length).fill(0);
  const counts = (): Counts => ({ marked: empty(), eligible: empty() });
  const cohorts: Cohorts = { all: counts(), recent: counts(), peers: counts(), regional: counts() };
  const { all, recent, peers, regional } = cohorts;
  // Once a group passes its threshold all of its marked points qualify.
  // Remember only the first few targets in case the account stops at the threshold.
  const firstInFamily = new Uint32Array(familyCount);
  const firstInBand = new Uint32Array(bandCount * 3);
  const totals = new Uint32Array(bandCount);
  const familyTotals = new Uint32Array(familyCount);
  const segments = { empty: 0, archivesOnly: 0, otherOnly: 0, mixed: 0 };
  const archives = groups.flatMap((g) => g.pointIds.map(() => g.category === "archives"));
  // Every account on a manifest has the same set of possible observations.
  // Accumulate eligibility once per band/family, then expand it at publication.
  const manifests = new Map<Int32Array, ReturnType<typeof newManifest>>();
  const loneFamilyMarks = empty();
  const belowPeerThreshold = empty();
  const atPeerThreshold = empty();
  // Client manifests can be much larger than the publication catalog. Bound
  // the extra reverse indices across the whole scan, even with many versions.
  let remainingIndexBytes = 2 * 1024 * 1024;
  function newManifest(projection: Int32Array, byteLength: number) {
    const slots = byteLength * 8;
    let targets: Int32Array | undefined;
    if (slots <= 4 * ids.length && slots * Int32Array.BYTES_PER_ELEMENT <= remainingIndexBytes) {
      targets = new Int32Array(slots).fill(-1);
      remainingIndexBytes -= targets.byteLength;
      for (let i = 0; i < ids.length; i++) {
        if (projection[i] >= 0) {
          targets[projection[i]] = i;
        }
      }
    }
    return {
      targets,
      accounts: 0,
      recent: 0,
      bands: Array<number>(bandCount).fill(0),
      families: Array<number>(familyCount).fill(0),
    };
  }
  let accounts = 0,
    recentAccounts = 0;
  function observe(projection: Int32Array, bytes: Uint8Array, lastAt: number | null) {
    let manifest = manifests.get(projection);
    if (!manifest) {
      manifest = newManifest(projection, bytes.length);
      manifests.set(projection, manifest);
    }
    const active = lastAt !== null && lastAt >= asOf - 30 * DAY_MS && lastAt <= asOf;
    accounts++;
    manifest.accounts++;
    if (active) {
      recentAccounts++;
      manifest.recent++;
    }
    totals.fill(0);
    familyTotals.fill(0);
    let hasArchive = false,
      hasOther = false;
    const { targets, families: eligibleFamilies } = manifest;
    function mark(i: number) {
      all.marked[i]++;
      if (active) {
        recent.marked[i]++;
      }
      const band = bands[i],
        family = families[i];
      const total = ++totals[band];
      if (total <= 3) {
        firstInBand[band * 3 + total - 1] = i;
      }
      if (++familyTotals[family] === 1) {
        firstInFamily[family] = i;
        eligibleFamilies[family]++;
      }
      if (archives[i]) {
        hasArchive = true;
      } else {
        hasOther = true;
      }
    }
    if (targets) {
      // Visit set bits only. A source point outside this catalog cannot qualify a peer.
      for (let byte = 0; byte < bytes.length; byte++) {
        for (let bits = bytes[byte]; bits; bits &= bits - 1) {
          const bit = 31 - Math.clz32(bits & -bits);
          const i = targets[byte * 8 + bit];
          if (i >= 0) {
            mark(i);
          }
        }
      }
    } else {
      for (let i = 0; i < ids.length; i++) {
        if (projection[i] >= 0 && getBitmapBit(bytes, projection[i])) {
          mark(i);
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
    // At exactly one family mark or three band marks, only the unmarked
    // siblings qualify. Remove each marked target from its own denominator.
    for (let family = 0; family < familyCount; family++) {
      if (familyTotals[family] === 1) {
        loneFamilyMarks[firstInFamily[family]]++;
      }
    }
    for (let band = 0; band < bandCount; band++) {
      const total = totals[band];
      if (total >= 3) {
        manifest.bands[band]++;
      }
      if (total <= 3) {
        const excluded = total === 3 ? atPeerThreshold : belowPeerThreshold;
        for (let j = 0; j < total; j++) {
          excluded[firstInBand[band * 3 + j]]++;
        }
      }
    }
  }
  function finish() {
    const points: [string, number, number][] = [];
    for (const cohort of [all, recent, peers, regional]) {
      cohort.eligible.fill(0);
    }
    for (const [projection, manifest] of manifests) {
      for (let i = 0; i < ids.length; i++) {
        if (projection[i] >= 0) {
          all.eligible[i] += manifest.accounts;
          recent.eligible[i] += manifest.recent;
          peers.eligible[i] += manifest.bands[bands[i]];
          regional.eligible[i] += manifest.families[families[i]];
        }
      }
    }
    for (let i = 0; i < ids.length; i++) {
      regional.eligible[i] -= loneFamilyMarks[i];
      regional.marked[i] = all.marked[i] - loneFamilyMarks[i];
      peers.eligible[i] -= atPeerThreshold[i];
      peers.marked[i] = all.marked[i] - atPeerThreshold[i] - belowPeerThreshold[i];
      for (const cohort of [all, recent, peers, regional]) {
        if (
          cohort.marked[i] < 0 ||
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

import catalog from "@/data/imageCoverageManifest.json";
import { sha256Hex } from "@/lib/crypto";
import {
  captureCollection,
  readCollectionBitmaps,
  readCollectionClock,
  readCollectionHistory,
  readCollectionManifest,
  readCollectionManifests,
  readCollectionReturns,
  saveCollectionSnapshot,
} from "@/repositories/progressCollection";
import { normalizeManifestPayload } from "@/services/progress/manifest";

import {
  createCollectionBitmapReader,
  createCollectionAccumulator,
  DAY_MS,
  MAX_HALF_WIDTH,
  MIN_ELIGIBLE,
  PUBLIC_COHORT,
  projectCollection,
  type CollectionGroup,
  type Cohorts,
} from "./aggregate";
import { scoreCollectionForecast } from "./evaluation";

const dateKey = (at: number) => new Date(at).toISOString().slice(0, 10);
const MANIFEST_BATCH_SIZE = 8;
const REFRESH_MS = 30 * 60_000;

async function evaluate(
  db: D1Database,
  asOf: number,
  startedAt: number,
  ids: string[],
  cohorts: Cohorts,
) {
  const forecasts: Record<number, unknown> = {},
    returns: Record<number, unknown> = {};
  const horizons = [7, 30, 90];
  const history = await readCollectionHistory(
    db,
    horizons.map((days) => dateKey(asOf - days * DAY_MS)),
  );
  for (const days of horizons) {
    const previous = history.get(dateKey(asOf - days * DAY_MS));
    if (previous) {
      const score = scoreCollectionForecast(
        {
          groups: JSON.parse(previous.groups_json),
          cohorts: JSON.parse(previous.cohorts_json),
        },
        ids,
        cohorts,
      );
      forecasts[days] = { from: previous.as_of, score };
    }
    // Skip partial observation days, including the deployment day.
    if (dateKey(asOf - (days + 31) * DAY_MS) > dateKey(startedAt)) {
      returns[days] = await readCollectionReturns(db, dateKey(asOf), days);
    }
  }
  return { forecasts, returns };
}

export async function publishCollection(
  db: D1Database,
  asOf: number,
  source: { sourceCommit: string; collectionGroups: CollectionGroup[] } = catalog,
) {
  const clock = await readCollectionClock(db);
  if (!clock) {
    throw new Error("Missing collection clock");
  }
  if (
    clock.public_cohort === PUBLIC_COHORT &&
    clock.published_at !== null &&
    asOf - clock.published_at < REFRESH_MS
  ) {
    return "fresh";
  }
  const groups = source.collectionGroups;
  const groupsJson = JSON.stringify(groups);
  const catalogHash = await sha256Hex(groupsJson);
  const accumulator = createCollectionAccumulator(groups, asOf);
  const projections = new Map<
    string,
    { indices: Int32Array; read: ReturnType<typeof createCollectionBitmapReader> }
  >();
  const captured = await captureCollection(db);
  // The first occurrence of each hash determines batch order. Keep only one
  // batch of raw manifests, validating each on first use in account order.
  const hashes = [...new Set(captured.accounts.map((row) => row.hash))];
  let nextBatch = 0;
  let manifests: Awaited<ReturnType<typeof readCollectionManifests>> | undefined;
  // A 1-bit bitmap uses four base64 characters per 24 points. Only double
  // the page size if the resulting payload stays below 1.5 MiB of markers.
  const pageSize = captured.accounts.every((row) => 4 * Math.ceil(row.size / 24) <= 1536)
    ? 1000
    : 500;
  for (let cursor = 0; cursor < captured.accounts.length; cursor += pageSize) {
    const page = captured.accounts.slice(cursor, cursor + pageSize);
    const deferred = page.filter((row) => row.inline_marker === null);
    const markers = deferred.length ? await readCollectionBitmaps(db, deferred) : undefined;
    for (const row of page) {
      const marker = row.inline_marker ?? markers?.get(row.owner);
      if (marker == null) {
        return "superseded";
      }
      let projection = projections.get(row.hash);
      if (!projection) {
        if (hashes[nextBatch] === row.hash) {
          manifests = await readCollectionManifests(
            db,
            hashes.slice(nextBatch, nextBatch + MANIFEST_BATCH_SIZE),
          );
          nextBatch += MANIFEST_BATCH_SIZE;
        }
        const batched = manifests?.get(row.hash);
        const raw =
          batched?.point_ids === null ? await readCollectionManifest(db, row.hash) : batched;
        if (!raw || raw.point_ids === null) {
          throw new Error("Missing collection source manifest");
        }
        const manifest = await normalizeManifestPayload({
          markerIndexHash: row.hash,
          pointIds: JSON.parse(raw.point_ids),
        });
        if (raw.point_count !== manifest.pointCount) {
          throw new Error("Inconsistent manifest size");
        }
        projection = {
          indices: projectCollection(accumulator.ids, manifest.indexById),
          read: createCollectionBitmapReader(row.hash, manifest.pointCount),
        };
        projections.set(row.hash, projection);
      }
      const bitmap = await projection.read(row, marker);
      accumulator.observe(projection.indices, bitmap, row.last_at);
    }
  }
  const { accounts, recentAccounts, segments, cohorts, points } = accumulator.finish();
  const evaluation = await evaluate(db, asOf, clock.started_at, accumulator.ids, cohorts);
  const published = await saveCollectionSnapshot(db, {
    day: dateKey(asOf),
    asOf,
    revision: captured.revision,
    receipt: captured.receipt,
    catalogHash,
    sourceCommit: source.sourceCommit,
    groupsJson,
    accounts,
    recentAccounts,
    publicJson: JSON.stringify({
      schemaVersion: 1,
      asOf,
      catalogHash,
      minimumEligible: MIN_ELIGIBLE,
      cohort: PUBLIC_COHORT,
      maxHalfWidth: MAX_HALF_WIDTH,
      points,
    }),
    cohortsJson: JSON.stringify(cohorts),
    diagnosticsJson: JSON.stringify({
      schemaVersion: 1,
      publicCohort: PUBLIC_COHORT,
      segments,
      manifests: projections.size,
      totalPoints: accumulator.ids.length,
      publishedPoints: points.length,
      ...evaluation,
    }),
  });
  if (!published) {
    return "superseded";
  }
  console.warn("[progress][collection] published", {
    asOf,
    accounts,
    recentAccounts,
    points: points.length,
    catalogHash,
  });
  return "published";
}

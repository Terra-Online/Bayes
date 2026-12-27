import { sha256Hex } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { getTextFromKv, putJsonToKv } from "@/lib/kvJson";
import type { Bindings } from "@/types/app";

import {
  cacheRegisteredManifest,
  createManifestDecoder,
  idsFromBitmap,
  withManifestIndex,
} from "./manifestIndex";
import {
  PROGRESS_BITS_PER_POINT,
  PROGRESS_FORMAT_VERSION,
  normalizeNonNegativeInt,
  nowTimestampMs,
  type ProgressManifestPayload,
} from "./model";

export type ProgressDoEnv = Bindings;

export type RegisteredManifest = Readonly<{
  markerIndexHash: string;
  formatVersion: number;
  bitsPerPoint: number;
  pointIds: readonly string[];
  pointCount: number;
  indexById: ReadonlyMap<string, number>;
}>;

type StoredManifest = Omit<RegisteredManifest, "indexById">;

function buildProgressManifestCacheKey(markerIndexHash: string): string {
  const version = "v1";
  return `progress:manifest:${version}:${markerIndexHash}`;
}

export function normalizePointIds(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value)) {
    throw new ApiError(422, "VALIDATION_ERROR", `${fieldName} must be an array.`);
  }

  const pointIds = new Set<string>();
  value.forEach((item) => {
    const id = String(item).trim();
    if (id) {
      pointIds.add(id);
    }
  });
  return [...pointIds];
}

export function buildCanonicalMarkerManifest(pointIds: string[]): string {
  return JSON.stringify({
    schemaVersion: 1,
    mapId: "endfield",
    points: pointIds,
  });
}

export function isSha256Hex(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

export async function normalizeManifestPayload(raw: unknown): Promise<RegisteredManifest> {
  if (!raw || typeof raw !== "object") {
    throw new ApiError(422, "VALIDATION_ERROR", "Invalid progress manifest payload.");
  }

  const payload = raw as ProgressManifestPayload;
  const markerIndexHash =
    typeof payload.markerIndexHash === "string" ? payload.markerIndexHash.trim().toLowerCase() : "";
  const pointIds = normalizePointIds(payload.pointIds, "pointIds");

  if (!isSha256Hex(markerIndexHash) || pointIds.length === 0) {
    throw new ApiError(422, "VALIDATION_ERROR", "Progress manifest metadata is incomplete.");
  }

  const computedHash = await sha256Hex(buildCanonicalMarkerManifest(pointIds));
  if (computedHash !== markerIndexHash) {
    throw new ApiError(
      422,
      "PROGRESS_MANIFEST_HASH_MISMATCH",
      "Progress manifest hash does not match point index.",
    );
  }

  return withManifestIndex(
    {
      markerIndexHash,
      formatVersion: PROGRESS_FORMAT_VERSION,
      bitsPerPoint: PROGRESS_BITS_PER_POINT,
      pointIds,
      pointCount: pointIds.length,
    },
    pointIds,
  );
}

export function pointIdsFromBitmap(bytes: Uint8Array, manifest: RegisteredManifest): string[] {
  return idsFromBitmap(bytes, manifest.pointIds, manifest.pointCount);
}

const decodeManifest = createManifestDecoder<StoredManifest, RegisteredManifest>((stored) =>
  withManifestIndex(stored, stored.pointIds),
);

function manifestToStored(manifest: RegisteredManifest): StoredManifest {
  return {
    markerIndexHash: manifest.markerIndexHash,
    formatVersion: manifest.formatVersion,
    bitsPerPoint: manifest.bitsPerPoint,
    pointIds: manifest.pointIds,
    pointCount: manifest.pointCount,
  };
}

export async function loadProgressManifest(
  env: ProgressDoEnv,
  markerIndexHash: string,
): Promise<RegisteredManifest | null> {
  const cached = decodeManifest(
    await getTextFromKv(env.OEM_KV, buildProgressManifestCacheKey(markerIndexHash)),
  );
  if (cached) {
    return cached;
  }

  const row = await env.DB.prepare(
    `SELECT marker_index_hash, format_version, bits_per_point, point_count, point_ids
       FROM progress_marker_manifests
       WHERE marker_index_hash = ?1
       LIMIT 1`,
  )
    .bind(markerIndexHash)
    .first<{
      marker_index_hash: string;
      format_version: number;
      bits_per_point: number;
      point_count: number;
      point_ids: string;
    }>();
  if (!row) {
    return null;
  }

  const pointIds = JSON.parse(row.point_ids) as string[];
  const manifest = withManifestIndex(
    {
      markerIndexHash: row.marker_index_hash,
      formatVersion: normalizeNonNegativeInt(row.format_version, PROGRESS_FORMAT_VERSION),
      bitsPerPoint: normalizeNonNegativeInt(row.bits_per_point, PROGRESS_BITS_PER_POINT),
      pointCount: normalizeNonNegativeInt(row.point_count, pointIds.length),
      pointIds,
    },
    pointIds,
  );
  await putJsonToKv(
    env.OEM_KV,
    buildProgressManifestCacheKey(manifest.markerIndexHash),
    manifestToStored(manifest),
  ).catch(() => undefined);
  return manifest;
}

export async function saveProgressManifest(
  env: ProgressDoEnv,
  manifest: RegisteredManifest,
): Promise<void> {
  const result = await env.DB.prepare(
    `INSERT INTO progress_marker_manifests
         (marker_index_hash, format_version, bits_per_point, point_count, point_ids, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(marker_index_hash) DO NOTHING`,
  )
    .bind(
      manifest.markerIndexHash,
      manifest.formatVersion,
      manifest.bitsPerPoint,
      manifest.pointCount,
      JSON.stringify(manifest.pointIds),
      nowTimestampMs(),
    )
    .run();
  await cacheRegisteredManifest(
    env.OEM_KV,
    buildProgressManifestCacheKey(manifest.markerIndexHash),
    manifestToStored(manifest),
    result.meta.changes,
  ).catch(() => undefined);
}

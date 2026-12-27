import { ApiError } from "@/lib/errors";
import type { UserProgressRecord, UserProgressWrite } from "@/repositories/users";

import { normalizeBitmapBytes } from "./bitmap";
import {
  loadProgressManifest,
  pointIdsFromBitmap,
  type ProgressDoEnv,
  type RegisteredManifest,
} from "./manifest";
import {
  isEmptyProgress,
  PROGRESS_HISTORY_LIMIT,
  progressStateFromUser,
  type ProgressState,
} from "./model";

export const syncSources = ["auto", "manual", "import", "overwrite", "exit"] as const;
type Snapshot = {
  version: number;
  source: string;
  restoredFrom: number | null;
  createdAt: number | null;
  total: number;
  added: number | null;
  removed: number | null;
};
export type HistoryWrite = {
  previous: ProgressState;
  previousRetained: string[];
  previousTotal: number;
  snapshot: Snapshot;
};

export function historyStatements(
  db: D1Database,
  uid: string,
  change: HistoryWrite,
  progress: UserProgressWrite,
  retained: string,
) {
  const { marker, markerIndexHash: hash } = progress;
  const { previous, previousRetained, previousTotal, snapshot: s } = change;
  const statements: D1PreparedStatement[] = [];
  // Capture the pre-upgrade state on the first write, including a first-write deletion.
  if (!isEmptyProgress(previous)) {
    statements.push(
      db
        .prepare(`INSERT INTO progress_snapshots
      (uid,version,marker_index_hash,marker,retained,source,created_at,total)
      VALUES (?,?,?,?,?,'legacy',?,?) ON CONFLICT(uid,version) DO NOTHING`)
        .bind(
          uid,
          previous.version,
          previous.markerIndexHash,
          previous.marker,
          JSON.stringify(previousRetained),
          previous.updatedAt,
          previousTotal,
        ),
    );
  }
  statements.push(
    db
      .prepare(`INSERT INTO progress_snapshots
    (uid,version,marker_index_hash,marker,retained,source,restored_from,created_at,total,added,removed)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(
        uid,
        s.version,
        hash,
        marker,
        retained,
        s.source,
        s.restoredFrom,
        s.createdAt,
        s.total,
        s.added,
        s.removed,
      ),
  );
  return statements;
}

// Count the projected bitmap independently of community stats, which start
// from a blank bitmap on index migrations. Do not materialize two ID lists
// on every auto-sync.
export function snapshotCounts(
  before: Uint8Array,
  after: Uint8Array,
  oldRetained: string[],
  newRetained: string[],
  manifest: RegisteredManifest,
) {
  const unknown = (ids: string[]) => new Set(ids.filter((id) => !manifest.indexById.has(id)));
  let previousTotal = 0;
  let added = 0;
  let removed = 0;
  if (oldRetained.length || newRetained.length) {
    const oldIds = unknown(oldRetained);
    const newIds = unknown(newRetained);
    previousTotal = oldIds.size;
    for (const id of oldIds) {
      if (!newIds.has(id)) {
        removed++;
      }
    }
    for (const id of newIds) {
      if (!oldIds.has(id)) {
        added++;
      }
    }
  }
  for (let i = 0; i < before.length; i++) {
    const a = before[i]!,
      b = after[i]!;
    previousTotal += byteCounts[a];
    if (a !== b) {
      added += byteCounts[b & ~a];
      removed += byteCounts[a & ~b];
    }
  }
  return { previousTotal, added, removed, total: previousTotal + added - removed };
}

const byteCounts = new Uint8Array(256);
for (let value = 1; value < byteCounts.length; value++) {
  byteCounts[value] = byteCounts[value >> 1] + (value & 1);
}

export async function snapshotPoints(
  env: ProgressDoEnv,
  uid: string,
  version: number,
  current: ProgressState,
  retained: string[],
) {
  // The current state occupies one slot even before its first snapshot write.
  // Bound preview and restore by the same window, including across gaps.
  const row =
    version === current.version && !isEmptyProgress(current)
      ? {
          marker: current.marker,
          hash: current.markerIndexHash,
          retained,
        }
      : await env.DB.prepare(
          `SELECT marker,marker_index_hash AS hash,retained FROM progress_snapshots
           WHERE uid=? AND version=? AND version IN (
             SELECT version FROM progress_snapshots WHERE uid=? AND version<?
             ORDER BY version DESC LIMIT ?
           )`,
        )
          .bind(uid, version, uid, current.version, PROGRESS_HISTORY_LIMIT - 1)
          .first<{ marker: string; hash: string; retained: string }>();
  if (!row) {
    throw new ApiError(404, "SNAPSHOT_NOT_FOUND", "This snapshot is unavailable.");
  }
  const manifest = await loadProgressManifest(env, row.hash);
  if (!manifest) {
    throw new ApiError(409, "PROGRESS_MANIFEST_NOT_REGISTERED", "Snapshot index unavailable.");
  }
  const bytes = normalizeBitmapBytes(row.marker, manifest.pointCount, manifest.bitsPerPoint);
  const stored =
    typeof row.retained === "string" ? (JSON.parse(row.retained) as string[]) : row.retained;
  return [
    ...new Set([
      ...pointIdsFromBitmap(bytes, manifest),
      ...stored.filter((id) => !manifest.indexById.has(id)),
    ]),
  ];
}

export async function readHistory(
  env: ProgressDoEnv,
  uid: string,
  user: UserProgressRecord | null,
  version: string | null,
) {
  const current = progressStateFromUser(user);
  const retained = user?.progressRetainedPointIds ?? [];
  if (version !== null) {
    if (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version))) {
      throw new ApiError(422, "VALIDATION_ERROR", "Invalid version.");
    }
    const pointIds = await snapshotPoints(env, uid, Number(version), current, retained);
    const active = await loadProgressManifest(env, current.markerIndexHash);
    if (!active) {
      throw new ApiError(409, "PROGRESS_MANIFEST_NOT_REGISTERED", "Current index unavailable.");
    }
    return {
      version: Number(version),
      pointIds,
      visible: pointIds.filter((id) => active.indexById.has(id)).length,
    };
  }
  const { results: items } =
    await env.DB.prepare(`SELECT version,source,restored_from AS restoredFrom,created_at AS createdAt,total,added,removed
    FROM progress_snapshots WHERE uid=? AND version<=? ORDER BY version DESC LIMIT ?`)
      .bind(uid, current.version, PROGRESS_HISTORY_LIMIT)
      .all<Snapshot>();
  if (!isEmptyProgress(current) && items[0]?.version !== current.version) {
    const points = await snapshotPoints(env, uid, current.version, current, retained);
    items.unshift({
      version: current.version,
      createdAt: current.updatedAt,
      total: points.length,
      source: "legacy",
      added: null,
      removed: null,
      restoredFrom: null,
    });
  }
  return {
    items: items.slice(0, PROGRESS_HISTORY_LIMIT),
    revision: current.revision,
    markerIndexHash: current.markerIndexHash,
  };
}

import {
  mapUserProgress,
  type UserProgressRecord,
  type UserProgressWrite,
} from "@/repositories/users";

import { historyStatements, type HistoryWrite } from "./history";
import type { ProgressStatsDelta } from "./model";

export type ProgressSyncMutationRecord = {
  requestHash: string;
  responseJson: string;
  resultVersion: number;
  createdAt: number;
};

export type ProgressStatsOutboxRecord = {
  id: number;
  eventId: string;
  uid: string;
  mutationId: string;
  markerIndexHash: string;
  payload: ProgressStatsDelta;
  attempts: number;
  createdAt: number;
};

type CommitProgressSyncOptions = {
  uid: string;
  mutationId: string;
  requestHash: string;
  responseJson: string;
  resultVersion: number;
  createdAt: number;
  statsEvent?: ProgressStatsDelta;
} & (
  | { progress: UserProgressWrite; history: HistoryWrite }
  | { progress?: undefined; history?: undefined }
);

const MUTATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const PROCESSED_OUTBOX_RETENTION_MS = 45 * 24 * 60 * 60 * 1_000;

type ProgressSyncInput =
  | { mutation: ProgressSyncMutationRecord; progress: null }
  | { mutation: null; progress: UserProgressRecord | null };

type ProgressSyncInputRow = Record<string, unknown> &
  (
    | {
        receipt_uid: string;
        request_hash: string;
        response_json: string;
        result_version: number;
        receipt_created_at: number;
      }
    | { receipt_uid: null; progress_owner_id: string | null }
  );

const progressColumns = `u.progress_version, u.progress_marker, u.progress_checksum,
  u.progress_marker_index_hash, u.progress_format_version, u.progress_bits_per_point,
  u.progress_point_count, u.progress_retained_point_ids, u.progress_updated_at,
  u.progress_last_mutation_id, u.progress_cloud_synced, u.progress_synced_at`;

export async function readUserProgress(
  db: D1Database,
  uid: string,
): Promise<UserProgressRecord | null> {
  const row = await db
    .prepare(`SELECT ${progressColumns} FROM users u WHERE u.id = ?1`)
    .bind(uid)
    .first<Record<string, unknown>>();
  return row ? mapUserProgress(row) : null;
}

/** A persisted receipt takes precedence even when there is no current user row. */
export async function readProgressSyncInput(
  db: D1Database,
  uid: string,
  mutationId: string,
): Promise<ProgressSyncInput> {
  const row = await db
    .prepare(
      `SELECT receipt.uid AS receipt_uid, receipt.request_hash, receipt.response_json,
              receipt.result_version, receipt.created_at AS receipt_created_at,
              u.id AS progress_owner_id, ${progressColumns}
       FROM (SELECT 1) AS anchor
       LEFT JOIN progress_sync_mutations AS receipt ON receipt.uid = ?1 AND receipt.mutation_id = ?2
       LEFT JOIN users AS u ON u.id = CASE WHEN receipt.uid IS NULL THEN ?1 END`,
    )
    .bind(uid, mutationId)
    .first<ProgressSyncInputRow>();

  if (row?.receipt_uid != null) {
    return {
      mutation: {
        requestHash: row.request_hash,
        responseJson: row.response_json,
        resultVersion: Number(row.result_version),
        createdAt: Number(row.receipt_created_at),
      },
      progress: null,
    };
  }
  return { mutation: null, progress: row?.progress_owner_id != null ? mapUserProgress(row) : null };
}

function prepareProgressUpdate(
  db: D1Database,
  uid: string,
  progress: UserProgressWrite,
  retained: string,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE users
       SET progress_version = ?2,
           progress_marker = ?3,
           progress_checksum = ?4,
           progress_marker_index_hash = ?5,
           progress_format_version = ?6,
           progress_bits_per_point = ?7,
           progress_point_count = ?8,
           progress_retained_point_ids = ?9,
           progress_updated_at = ?10,
           progress_last_mutation_id = ?11,
           progress_cloud_synced = ?12,
           progress_synced_at = COALESCE(?13, progress_synced_at),
           last_active = CURRENT_TIMESTAMP
       WHERE id = ?1`,
    )
    .bind(
      uid,
      progress.version,
      progress.marker,
      progress.checksum,
      progress.markerIndexHash,
      progress.formatVersion,
      progress.bitsPerPoint,
      progress.pointCount,
      retained,
      progress.updatedAt,
      progress.clientMutationId,
      progress.cloudSynced ? 1 : 0,
      progress.syncedAt,
    );
}

export async function commitProgressSync(
  db: D1Database,
  options: CommitProgressSyncOptions,
): Promise<ProgressStatsOutboxRecord | undefined> {
  const statements: D1PreparedStatement[] = [];
  if (options.progress) {
    const retained = JSON.stringify(options.progress.retainedPointIds);
    statements.push(prepareProgressUpdate(db, options.uid, options.progress, retained));
    statements.push(
      ...historyStatements(db, options.uid, options.history, options.progress, retained),
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO progress_sync_mutations
         (uid, mutation_id, request_hash, response_json, result_version, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(
        options.uid,
        options.mutationId,
        options.requestHash,
        options.responseJson,
        options.resultVersion,
        options.createdAt,
      ),
  );

  if (options.statsEvent) {
    // The new event has the greatest id. Exclude it explicitly so the
    // predecessor check is independent of visibility of the RETURNING row.
    statements.push(
      db
        .prepare(
          `INSERT INTO progress_stats_outbox
           (event_id, uid, mutation_id, marker_index_hash, payload, status, attempts,
            next_attempt_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, ?6)
         RETURNING id, EXISTS (
           SELECT 1 FROM progress_stats_outbox earlier
           WHERE earlier.uid = ?2 AND earlier.status <> 'processed' AND earlier.event_id <> ?1
         ) AS has_predecessor`,
        )
        .bind(
          options.statsEvent.eventId,
          options.uid,
          options.mutationId,
          options.statsEvent.markerIndexHash,
          JSON.stringify(options.statsEvent),
          options.createdAt,
        ),
    );
  }

  const inserted = (await db.batch<{ id: number; has_predecessor: number }>(statements)).at(-1)
    ?.results?.[0];
  const event = options.statsEvent;
  if (!event || inserted?.has_predecessor !== 0 || !Number.isSafeInteger(inserted.id)) {
    return undefined;
  }
  return {
    id: inserted.id,
    eventId: event.eventId,
    uid: options.uid,
    mutationId: options.mutationId,
    markerIndexHash: event.markerIndexHash,
    payload: event,
    attempts: 0,
    createdAt: options.createdAt,
  };
}

function mapOutboxRow(row: Record<string, unknown>): ProgressStatsOutboxRecord {
  const payload = JSON.parse(String(row.payload)) as ProgressStatsDelta;
  return {
    id: Number(row.id),
    eventId: String(row.event_id),
    uid: String(row.uid),
    mutationId: String(row.mutation_id),
    markerIndexHash: String(row.marker_index_hash),
    payload,
    attempts: Number(row.attempts ?? 0),
    createdAt: Number(row.created_at),
  };
}

const OUTBOX_SELECT = `
  SELECT event.id, event.event_id, event.uid, event.mutation_id,
         event.marker_index_hash, event.payload, event.attempts, event.created_at
  FROM progress_stats_outbox event
  WHERE event.status IN ('pending', 'retry')
    AND event.next_attempt_at <= ?1`;

export async function listDispatchableProgressStatsEvents(
  db: D1Database,
  now: number,
  limit: number,
  uid?: string,
): Promise<ProgressStatsOutboxRecord[]> {
  if (uid) {
    // Only the first unprocessed event can be ready. Look it up before
    // checking readiness so a blocked or delayed head still fences its owner.
    const row = await db
      .prepare(`${OUTBOX_SELECT} AND event.id = (
        SELECT id FROM progress_stats_outbox
        WHERE uid = ?2 AND status <> 'processed'
        ORDER BY id LIMIT 1
      )`)
      .bind(now, uid)
      .first<Record<string, unknown>>();
    return row ? [mapOutboxRow(row)] : [];
  }
  const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const statement = db.prepare(
    `${OUTBOX_SELECT}
     AND NOT EXISTS (
       SELECT 1
       FROM progress_stats_outbox earlier
       WHERE earlier.uid = event.uid
         AND earlier.id < event.id
         AND earlier.status <> 'processed'
     )
     ORDER BY event.next_attempt_at ASC, event.id ASC
     LIMIT ?2`,
  );
  const result = await statement.bind(now, boundedLimit).all<Record<string, unknown>>();
  return (result.results ?? []).map(mapOutboxRow);
}

export async function markProgressStatsEventProcessed(
  db: D1Database,
  event: ProgressStatsOutboxRecord,
  processedAt: number,
): Promise<boolean> {
  // Only skip the next lookup when this acknowledgement saw no other
  // outstanding work for its owner. A concurrent acknowledgement or deletion
  // returns no row, so recheck normally. Later inserts start their own drain.
  const result = await db
    .prepare(
      `UPDATE progress_stats_outbox
     SET status = 'processed', processed_at = ?2, last_error = NULL
     WHERE event_id = ?1 AND status <> 'processed'
     RETURNING EXISTS (
       SELECT 1 FROM progress_stats_outbox
       WHERE uid = ?3 AND id <> ?4 AND status <> 'processed'
     ) AS has_successor`,
    )
    .bind(event.eventId, processedAt, event.uid, event.id)
    .first<{ has_successor: number }>();
  return result?.has_successor !== 0;
}

export async function markProgressStatsEventFailed(
  db: D1Database,
  options: {
    eventId: string;
    blocked: boolean;
    attempts: number;
    nextAttemptAt: number;
    error: string;
  },
): Promise<void> {
  await db
    .prepare(
      `UPDATE progress_stats_outbox
     SET status = ?2,
         attempts = ?3,
         next_attempt_at = ?4,
         last_error = ?5
     WHERE event_id = ?1 AND status <> 'processed'`,
    )
    .bind(
      options.eventId,
      options.blocked ? "blocked" : "retry",
      options.attempts,
      options.nextAttemptAt,
      options.error.slice(0, 2_000),
    )
    .run();
}

export async function cleanupProgressConsistencyRecords(
  db: D1Database,
  now: number,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `DELETE FROM progress_sync_mutations
       WHERE rowid IN (
         SELECT rowid FROM progress_sync_mutations
         WHERE created_at < ?1
         ORDER BY created_at ASC
         LIMIT 500
       )`,
      )
      .bind(now - MUTATION_RETENTION_MS),
    db
      .prepare(
        `DELETE FROM progress_stats_outbox
       WHERE id IN (
         SELECT id FROM progress_stats_outbox
         WHERE status = 'processed' AND processed_at < ?1
         ORDER BY processed_at ASC
         LIMIT 500
       )`,
      )
      .bind(now - PROCESSED_OUTBOX_RETENTION_MS),
    db
      .prepare(
        `DELETE FROM archive_progress_sync_mutations
       WHERE rowid IN (
         SELECT rowid FROM archive_progress_sync_mutations
         WHERE created_at < ?1
         ORDER BY created_at ASC
         LIMIT 500
       )`,
      )
      .bind(now - MUTATION_RETENTION_MS),
  ]);
}

export async function getProgressStatsOutboxHealth(
  db: D1Database,
  now: number,
): Promise<{
  pending: number;
  blocked: number;
  oldestAgeMs: number;
}> {
  const row = await db
    .prepare(
      `SELECT
       SUM(CASE WHEN status IN ('pending', 'retry') THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
       MIN(CASE WHEN status IN ('pending', 'retry') THEN created_at ELSE NULL END) AS oldest_created_at
     FROM progress_stats_outbox
     WHERE status IN ('pending', 'retry', 'blocked')`,
    )
    .first<{
      pending: number | null;
      blocked: number | null;
      oldest_created_at: number | null;
    }>();
  const oldestCreatedAt = Number(row?.oldest_created_at ?? now);
  return {
    pending: Number(row?.pending ?? 0),
    blocked: Number(row?.blocked ?? 0),
    oldestAgeMs:
      row?.oldest_created_at === null || row?.oldest_created_at === undefined
        ? 0
        : Math.max(0, now - oldestCreatedAt),
  };
}

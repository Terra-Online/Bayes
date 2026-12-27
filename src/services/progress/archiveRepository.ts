import {
  ARCHIVE_PROGRESS_BITS_PER_ARCHIVE,
  ARCHIVE_PROGRESS_FORMAT_VERSION,
  emptyArchiveProgressState,
  type ArchiveProgressState,
} from "./archiveModel";

export type ArchiveProgressSyncMutationRecord = {
  requestHash: string;
  responseJson: string;
  resultVersion: number;
};

type ArchiveRow = {
  version: number;
  marker: string;
  checksum: string;
  archive_index_hash: string;
  format_version: number;
  bits_per_archive: number;
  archive_count: number;
  retained_archive_ids: string;
  updated_at: number | null;
};

const archiveColumns = `p.version, p.marker, p.checksum, p.archive_index_hash, p.format_version,
                       p.bits_per_archive, p.archive_count, p.retained_archive_ids, p.updated_at`;

type CommitArchiveProgressSyncOptions = {
  uid: string;
  mutationId: string;
  requestHash: string;
  responseJson: string;
  resultVersion: number;
  createdAt: number;
  progress?: ArchiveProgressState;
};

function parseArchiveIds(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? [...new Set(parsed.map((item) => String(item).trim()).filter(Boolean))]
      : [];
  } catch {
    return [];
  }
}

export async function getUserArchiveProgress(
  db: D1Database,
  uid: string,
): Promise<ArchiveProgressState> {
  const row = await db
    .prepare(`SELECT ${archiveColumns} FROM user_archive_progress p WHERE uid = ?1 LIMIT 1`)
    .bind(uid)
    .first<ArchiveRow>();
  return row ? archiveState(row) : emptyArchiveProgressState();
}

function archiveState(row: ArchiveRow): ArchiveProgressState {
  const checksum = String(row.checksum ?? "");
  return {
    version: Math.max(0, Number(row.version) || 0),
    revision: checksum,
    marker: String(row.marker ?? ""),
    checksum,
    archiveIndexHash: String(row.archive_index_hash ?? ""),
    formatVersion: Math.max(0, Number(row.format_version) || ARCHIVE_PROGRESS_FORMAT_VERSION),
    bitsPerArchive: Math.max(0, Number(row.bits_per_archive) || ARCHIVE_PROGRESS_BITS_PER_ARCHIVE),
    archiveCount: Math.max(0, Number(row.archive_count) || 0),
    retainedArchiveIds: parseArchiveIds(row.retained_archive_ids),
    updatedAt: row.updated_at === null ? null : Number(row.updated_at),
  };
}

// Match map sync: a durable replay wins, a missing owner is distinct from
// an existing owner with no archive bitmap.
export async function readArchiveProgressSyncInput(
  db: D1Database,
  uid: string,
  mutationId: string,
): Promise<
  | { mutation: ArchiveProgressSyncMutationRecord; progress: null }
  | { mutation: null; progress: ArchiveProgressState | null }
> {
  const row = await db
    .prepare(
      `SELECT r.uid AS receipt_uid, r.request_hash, r.response_json, r.result_version,
              u.id AS owner_id, p.uid AS archive_uid, ${archiveColumns}
       FROM (SELECT 1) AS anchor
       LEFT JOIN archive_progress_sync_mutations r ON r.uid = ?1 AND r.mutation_id = ?2
       LEFT JOIN users u ON u.id = CASE WHEN r.uid IS NULL THEN ?1 END
       LEFT JOIN user_archive_progress p ON p.uid = u.id`,
    )
    .bind(uid, mutationId)
    .first<
      ArchiveRow & {
        receipt_uid: string | null;
        owner_id: string | null;
        archive_uid: string | null;
        request_hash: string;
        response_json: string;
        result_version: number;
      }
    >();
  if (row?.receipt_uid != null) {
    return {
      mutation: {
        requestHash: row.request_hash,
        responseJson: row.response_json,
        resultVersion: Number(row.result_version),
      },
      progress: null,
    };
  }
  if (row?.owner_id == null) {
    return { mutation: null, progress: null };
  }
  return {
    mutation: null,
    progress: row.archive_uid == null ? emptyArchiveProgressState() : archiveState(row),
  };
}

export async function commitArchiveProgressSync(
  db: D1Database,
  options: CommitArchiveProgressSyncOptions,
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  if (options.progress) {
    statements.push(
      db
        .prepare(
          `INSERT INTO user_archive_progress
         (uid, version, marker, checksum, archive_index_hash, format_version,
          bits_per_archive, archive_count, retained_archive_ids, updated_at, last_mutation_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT(uid) DO UPDATE SET
         version = excluded.version,
         marker = excluded.marker,
         checksum = excluded.checksum,
         archive_index_hash = excluded.archive_index_hash,
         format_version = excluded.format_version,
         bits_per_archive = excluded.bits_per_archive,
         archive_count = excluded.archive_count,
         retained_archive_ids = excluded.retained_archive_ids,
         updated_at = excluded.updated_at,
         last_mutation_id = excluded.last_mutation_id`,
        )
        .bind(
          options.uid,
          options.progress.version,
          options.progress.marker,
          options.progress.checksum,
          options.progress.archiveIndexHash,
          options.progress.formatVersion,
          options.progress.bitsPerArchive,
          options.progress.archiveCount,
          JSON.stringify(options.progress.retainedArchiveIds),
          options.progress.updatedAt,
          options.mutationId,
        ),
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO archive_progress_sync_mutations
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
  statements.push(
    db.prepare("UPDATE users SET last_active = CURRENT_TIMESTAMP WHERE id = ?1").bind(options.uid),
  );
  await db.batch(statements);
}

export type CollectionAccount = {
  cursor: number;
  hash: string;
  marker: string;
  checksum: string;
  size: number;
  bits: number;
  format: number;
  last_at: number | null;
};

export function readCollectionClock(db: D1Database) {
  return db
    .prepare(`SELECT revision, started_at,
    (SELECT max(as_of) FROM progress_collection_snapshots) AS published_at
    FROM progress_collection_clock WHERE id=1`)
    .first<{
      revision: number;
      started_at: number;
      published_at: number | null;
    }>();
}

export function readCollectionAccounts(db: D1Database, cursor: number, limit: number) {
  return db
    .prepare(`SELECT u.rowid AS cursor, progress_marker_index_hash AS hash,
      progress_marker AS marker, progress_checksum AS checksum,
      progress_point_count AS size, progress_bits_per_point AS bits,
      progress_format_version AS format,
      (SELECT last_at FROM progress_collection_activity a
        WHERE a.uid=u.id ORDER BY day DESC LIMIT 1) AS last_at
    FROM users u WHERE u.rowid>? AND u.progress_cloud_synced=1
    ORDER BY u.rowid LIMIT ?`)
    .bind(cursor, limit)
    .all<CollectionAccount>();
}

export function readCollectionManifest(db: D1Database, hash: string) {
  return db
    .prepare(`SELECT point_ids, point_count FROM progress_marker_manifests
    WHERE marker_index_hash=? AND bits_per_point=1 AND format_version=1`)
    .bind(hash)
    .first<{ point_ids: string; point_count: number }>();
}

export function readPublicCollection(db: D1Database) {
  return db
    .prepare(
      "SELECT as_of, public_json FROM progress_collection_snapshots ORDER BY as_of DESC LIMIT 1",
    )
    .first<{ as_of: number; public_json: string }>();
}

export function readCollectionHistory(db: D1Database, day: string) {
  return db
    .prepare(`SELECT as_of, cohorts_json, groups_json FROM progress_collection_snapshots
    JOIN progress_collection_catalogs USING(catalog_hash) WHERE day=?`)
    .bind(day)
    .first<{ as_of: number; cohorts_json: string; groups_json: string }>();
}

// Evaluate one fully observed cohort per horizon. Count return to sync,
// never infer an in-game logout from a missing request.
export function readCollectionReturns(db: D1Database, day: string, horizon: number) {
  return db
    .prepare(`WITH episodes AS (
    SELECT (SELECT min(b.day) FROM progress_collection_activity b
      WHERE b.uid=a.uid AND b.day>a.day) AS next_day
    FROM progress_collection_activity a WHERE a.day=date(?1,?2)
  )
  SELECT count(*) AS dormant, count(next_day) FILTER (WHERE next_day<?1) AS returned
  FROM episodes WHERE next_day IS NULL OR next_day>=date(?1,?3)`)
    .bind(day, `-${31 + horizon} days`, `-${horizon} days`)
    .first<{ dormant: number; returned: number }>();
}

export async function saveCollectionSnapshot(
  db: D1Database,
  snapshot: {
    day: string;
    asOf: number;
    revision: number;
    catalogHash: string;
    sourceCommit: string;
    groupsJson: string;
    accounts: number;
    recentAccounts: number;
    publicJson: string;
    cohortsJson: string;
    diagnosticsJson: string;
  },
) {
  // A concurrent sync or account deletion invalidates the entire paginated read.
  const [, published] = await db.batch([
    db
      .prepare(`INSERT INTO progress_collection_catalogs(catalog_hash,source_commit,groups_json)
       VALUES (?,?,?) ON CONFLICT(catalog_hash) DO NOTHING`)
      .bind(snapshot.catalogHash, snapshot.sourceCommit, snapshot.groupsJson),
    db
      .prepare(`INSERT INTO progress_collection_snapshots
       (day,as_of,revision,catalog_hash,accounts,recent_accounts,public_json,cohorts_json,diagnostics_json)
       SELECT ?,?,revision,?,?,?,?,?,? FROM progress_collection_clock
       WHERE id=1 AND revision=? AND NOT EXISTS
         (SELECT 1 FROM progress_collection_snapshots WHERE as_of>=?)
       ON CONFLICT(day) DO UPDATE SET as_of=excluded.as_of,revision=excluded.revision,
         catalog_hash=excluded.catalog_hash,accounts=excluded.accounts,recent_accounts=excluded.recent_accounts,
         public_json=excluded.public_json,cohorts_json=excluded.cohorts_json,diagnostics_json=excluded.diagnostics_json`)
      .bind(
        snapshot.day,
        snapshot.asOf,
        snapshot.catalogHash,
        snapshot.accounts,
        snapshot.recentAccounts,
        snapshot.publicJson,
        snapshot.cohortsJson,
        snapshot.diagnosticsJson,
        snapshot.revision,
        snapshot.asOf,
      ),
  ]);
  return published.meta.changes === 1;
}

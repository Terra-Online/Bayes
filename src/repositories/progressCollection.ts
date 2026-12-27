export type CollectionAccount = {
  owner: number;
  version: number;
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
    (SELECT max(as_of) FROM progress_collection_snapshots) AS published_at,
    (SELECT json_extract(diagnostics_json, '$.publicCohort') FROM progress_collection_snapshots
      ORDER BY as_of DESC LIMIT 1) AS public_cohort
    FROM progress_collection_clock WHERE id=1`)
    .first<{
      revision: number;
      started_at: number;
      published_at: number | null;
      public_cohort: string | null;
    }>();
}

// Co-read small bitmaps during the same scan that pins versions and checksums.
// The rowid interval and byte limit cap additional bitmap data at 4 MiB even
// with gaps in the rowids. Neither bound filters accounts out of the cohort.
const INLINE_BITMAP_ROWS = 4096;
const INLINE_BITMAP_BYTES = 1024;
type CapturedAccount = Omit<CollectionAccount, "marker"> & { inline_marker: string | null };

export async function captureCollection(db: D1Database) {
  const [clock, rows] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT revision,coalesce((SELECT max(rowid) FROM progress_sync_mutations),0) AS receipt
      FROM progress_collection_clock WHERE id=1`),
    db
      .prepare(`SELECT u.rowid AS owner, progress_version AS version, progress_marker_index_hash AS hash,
      progress_checksum AS checksum,
      progress_point_count AS size, progress_bits_per_point AS bits,
      progress_format_version AS format,
      CASE WHEN u.rowid > (SELECT max(rowid) - ?1 FROM users)
        AND typeof(u.progress_marker) = 'text' AND length(CAST(u.progress_marker AS BLOB)) <= ?2
        THEN u.progress_marker END AS inline_marker,
      (SELECT last_at FROM progress_collection_activity a
        WHERE a.uid=u.id ORDER BY day DESC LIMIT 1) AS last_at
    FROM users u WHERE u.progress_cloud_synced=1 ORDER BY u.rowid`)
      .bind(INLINE_BITMAP_ROWS, INLINE_BITMAP_BYTES),
  ]);
  return {
    revision: Number(clock.results[0].revision),
    receipt: Number(clock.results[0].receipt),
    accounts: rows.results as CapturedAccount[],
  };
}

// A row from json_each is itself a D1 row read. Group the page into small
// blocks and resolve each owner's pinned version by primary key in one query.
// Only integer positions from this module appear in SQL. All account data is bound.
const BITMAP_BLOCK = 16;
const bitmapFor = (
  position: string,
) => `CASE WHEN u.progress_version=json_extract(p.value,'$${position}[1]')
     THEN u.progress_marker ELSE (SELECT marker FROM progress_snapshots s
      WHERE s.uid=u.id AND s.version=json_extract(p.value,'$${position}[1]')) END`;
const bitmapColumns = Array.from(
  { length: BITMAP_BLOCK },
  (_, i) =>
    `(SELECT ${bitmapFor(`[${i}]`)} FROM users u WHERE u.rowid=json_extract(p.value,'$[${i}][0]')) AS m${i}`,
).join(", ");

export async function readCollectionBitmaps(
  db: D1Database,
  page: Omit<CollectionAccount, "marker">[],
) {
  const keys = page.map((row) => [row.owner, row.version]);
  if (keys.length >= BITMAP_BLOCK) {
    const blocks = [];
    for (let index = 0; index < keys.length; index += BITMAP_BLOCK) {
      blocks.push(keys.slice(index, index + BITMAP_BLOCK));
    }
    const rows = await db
      .prepare(`SELECT p.key, ${bitmapColumns} FROM json_each(?) p`)
      .bind(JSON.stringify(blocks))
      .raw<[number, ...(string | null)[]]>();
    const markers = new Map<number, string | null>();
    for (const [index, ...block] of rows) {
      const base = index * BITMAP_BLOCK;
      for (let i = 0; i < BITMAP_BLOCK && base + i < page.length; i++) {
        markers.set(page[base + i].owner, block[i]);
      }
    }
    return markers;
  }
  const { results } = await db
    .prepare(`SELECT u.rowid AS owner, ${bitmapFor("")} AS marker
    FROM json_each(?) p CROSS JOIN users u WHERE u.rowid=json_extract(p.value,'$[0]')`)
    .bind(JSON.stringify(keys))
    .all<{ owner: number; marker: string | null }>();
  return new Map(results.map((row) => [row.owner, row.marker]));
}

export async function readCollectionManifests(db: D1Database, hashes: string[]) {
  // Bound the raw JSON in a batch independently of the number of point IDs.
  // An unusually long manifest is read on its own when its account is reached.
  const bytesPerManifest = Math.floor((2 * 1024 * 1024) / hashes.length);
  const { results } = await db
    .prepare(`SELECT marker_index_hash, point_count,
      CASE WHEN length(CAST(point_ids AS BLOB)) <= ? THEN point_ids END AS point_ids
    FROM progress_marker_manifests
    WHERE marker_index_hash IN (SELECT value FROM json_each(?))
      AND bits_per_point=1 AND format_version=1`)
    .bind(bytesPerManifest, JSON.stringify(hashes))
    .all<{ marker_index_hash: string; point_ids: string | null; point_count: number }>();
  return new Map(results.map((row) => [row.marker_index_hash, row]));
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

export async function readCollectionHistory(db: D1Database, days: string[]) {
  const { results } = await db
    .prepare(`SELECT day, as_of, cohorts_json, groups_json FROM progress_collection_snapshots
    JOIN progress_collection_catalogs USING(catalog_hash) WHERE day IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(days))
    .all<{ day: string; as_of: number; cohorts_json: string; groups_json: string }>();
  return new Map(results.map((row) => [row.day, row]));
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
    receipt: number;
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
  // Each accepted sync advances revision once and appends one receipt.
  // A deletion increments revision without a receipt, invalidating this read.
  const [, published] = await db.batch([
    db
      .prepare(`INSERT INTO progress_collection_catalogs(catalog_hash,source_commit,groups_json)
       VALUES (?,?,?) ON CONFLICT(catalog_hash) DO NOTHING`)
      .bind(snapshot.catalogHash, snapshot.sourceCommit, snapshot.groupsJson),
    db
      .prepare(`INSERT INTO progress_collection_snapshots
       (day,as_of,revision,catalog_hash,accounts,recent_accounts,public_json,cohorts_json,diagnostics_json)
       SELECT ?,?,?,?,?,?,?,?,? FROM progress_collection_clock
       WHERE id=1 AND revision=?+(SELECT count(*) FROM progress_sync_mutations WHERE rowid>?) AND NOT EXISTS
         (SELECT 1 FROM progress_collection_snapshots WHERE as_of>=?)
       ON CONFLICT(day) DO UPDATE SET as_of=excluded.as_of,revision=excluded.revision,
         catalog_hash=excluded.catalog_hash,accounts=excluded.accounts,recent_accounts=excluded.recent_accounts,
         public_json=excluded.public_json,cohorts_json=excluded.cohorts_json,diagnostics_json=excluded.diagnostics_json`)
      .bind(
        snapshot.day,
        snapshot.asOf,
        snapshot.revision,
        snapshot.catalogHash,
        snapshot.accounts,
        snapshot.recentAccounts,
        snapshot.publicJson,
        snapshot.cohortsJson,
        snapshot.diagnosticsJson,
        snapshot.revision,
        snapshot.receipt,
        snapshot.asOf,
      ),
  ]);
  return published.meta.changes === 1;
}

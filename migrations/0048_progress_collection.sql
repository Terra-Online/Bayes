-- Keep account facts separate from anonymous, reproducible daily releases.
-- *_at = server Unix milliseconds. day = UTC date. No additional personal bitmaps.
CREATE TABLE progress_collection_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
INSERT INTO progress_collection_clock (id, started_at) VALUES (1, unixepoch() * 1000);

CREATE TABLE progress_collection_exposure (
  uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  marker_index_hash TEXT NOT NULL,
  first_at INTEGER,
  last_at INTEGER,
  PRIMARY KEY (uid, marker_index_hash)
) WITHOUT ROWID;

-- Current membership is evidence of a manifest, not of when it was used.
INSERT INTO progress_collection_exposure (uid, marker_index_hash)
SELECT id, progress_marker_index_hash FROM users WHERE progress_cloud_synced = 1;

CREATE TABLE progress_collection_activity (
  uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  sync_count INTEGER NOT NULL,
  detailed_count INTEGER NOT NULL DEFAULT 0,
  write_count INTEGER NOT NULL DEFAULT 0,
  added_count INTEGER NOT NULL DEFAULT 0,
  removed_count INTEGER NOT NULL DEFAULT 0,
  import_count INTEGER NOT NULL DEFAULT 0,
  restore_count INTEGER NOT NULL DEFAULT 0,
  last_total INTEGER,
  PRIMARY KEY (uid, day)
) WITHOUT ROWID;
CREATE INDEX idx_progress_collection_activity_day ON progress_collection_activity(day);

-- Backfill accepted requests, including unchanged writes. Outbox-only history
-- is partial and may prove membership but cannot measure sync frequency.
INSERT INTO progress_collection_activity (uid, day, first_at, last_at, sync_count)
SELECT uid, date(created_at / 1000, 'unixepoch'), min(created_at), max(created_at), count(*)
FROM progress_sync_mutations GROUP BY uid, date(created_at / 1000, 'unixepoch');

INSERT INTO progress_collection_exposure (uid, marker_index_hash, first_at, last_at)
SELECT uid, hash, min(at), max(at) FROM (
  SELECT uid, json_extract(response_json, '$.progress.markerIndexHash') AS hash, created_at AS at
  FROM progress_sync_mutations
  UNION ALL
  SELECT uid, marker_index_hash, created_at FROM progress_stats_outbox
) WHERE hash IS NOT NULL GROUP BY uid, hash
ON CONFLICT(uid, marker_index_hash) DO UPDATE SET first_at=excluded.first_at, last_at=excluded.last_at;

-- The receipt is the idempotency boundary. Snapshot and user updates precede
-- it in the same D1 batch. Failed batches and replayed requests contribute zero.
CREATE TRIGGER progress_collection_on_sync AFTER INSERT ON progress_sync_mutations
BEGIN
  INSERT INTO progress_collection_activity
    (uid, day, first_at, last_at, sync_count, detailed_count, write_count,
     added_count, removed_count, import_count, restore_count, last_total)
  SELECT NEW.uid, date(NEW.created_at / 1000, 'unixepoch'), NEW.created_at, NEW.created_at, 1, 1,
    u.progress_last_mutation_id IS NEW.mutation_id,
    CASE WHEN u.progress_last_mutation_id IS NEW.mutation_id THEN coalesce(s.added,0) ELSE 0 END,
    CASE WHEN u.progress_last_mutation_id IS NEW.mutation_id THEN coalesce(s.removed,0) ELSE 0 END,
    u.progress_last_mutation_id IS NEW.mutation_id AND s.source IS 'import',
    u.progress_last_mutation_id IS NEW.mutation_id AND s.source IS 'restore', s.total
  FROM users u LEFT JOIN progress_snapshots s ON s.uid=u.id AND s.version=NEW.result_version
  WHERE u.id=NEW.uid AND u.progress_cloud_synced=1
  ON CONFLICT(uid, day) DO UPDATE SET
    first_at=min(first_at, excluded.first_at), last_at=max(last_at, excluded.last_at),
    sync_count=sync_count+1, detailed_count=detailed_count+1,
    write_count=write_count+excluded.write_count,
    added_count=added_count+excluded.added_count, removed_count=removed_count+excluded.removed_count,
    import_count=import_count+excluded.import_count, restore_count=restore_count+excluded.restore_count,
    last_total=excluded.last_total;

  INSERT INTO progress_collection_exposure (uid, marker_index_hash, first_at, last_at)
  SELECT NEW.uid, progress_marker_index_hash, NEW.created_at, NEW.created_at
  FROM users WHERE id=NEW.uid AND progress_cloud_synced=1
  ON CONFLICT(uid, marker_index_hash) DO UPDATE SET
    first_at=min(coalesce(first_at, excluded.first_at), excluded.first_at),
    last_at=max(coalesce(last_at, excluded.last_at), excluded.last_at);

  UPDATE progress_collection_clock SET revision=revision+1 WHERE id=1;
END;
CREATE TRIGGER progress_collection_on_delete AFTER DELETE ON users WHEN OLD.progress_cloud_synced=1
BEGIN
  UPDATE progress_collection_clock SET revision=revision+1 WHERE id=1;
END;

CREATE TABLE progress_collection_catalogs (
  catalog_hash TEXT PRIMARY KEY,
  source_commit TEXT NOT NULL,
  groups_json TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE progress_collection_snapshots (
  day TEXT PRIMARY KEY,
  as_of INTEGER NOT NULL UNIQUE,
  revision INTEGER NOT NULL,
  catalog_hash TEXT NOT NULL REFERENCES progress_collection_catalogs(catalog_hash),
  accounts INTEGER NOT NULL,
  recent_accounts INTEGER NOT NULL,
  public_json TEXT NOT NULL,
  cohorts_json TEXT NOT NULL,
  diagnostics_json TEXT NOT NULL
) WITHOUT ROWID;

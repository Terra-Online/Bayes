CREATE TABLE progress_snapshots (
  uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  marker_index_hash TEXT NOT NULL,
  marker TEXT NOT NULL,
  retained TEXT NOT NULL,
  source TEXT NOT NULL,
  restored_from INTEGER,
  created_at INTEGER,
  total INTEGER NOT NULL,
  added INTEGER,
  removed INTEGER,
  PRIMARY KEY (uid, version)
) WITHOUT ROWID;

CREATE TABLE heatmap_preference (
  uid TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  changed_at TEXT NOT NULL,
  notice_version TEXT NOT NULL
);

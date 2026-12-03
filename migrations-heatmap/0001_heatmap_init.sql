CREATE TABLE hm_hour_state (
  hour INTEGER PRIMARY KEY,
  sealed INTEGER NOT NULL DEFAULT 0,
  sealed_at TEXT
);
CREATE INDEX idx_hm_hour_state_seal ON hm_hour_state (sealed, hour);

CREATE TABLE hm_seen (
  hour INTEGER NOT NULL,
  tag BLOB NOT NULL,
  PRIMARY KEY (hour, tag)
) WITHOUT ROWID;

CREATE TABLE hm_cell (
  hour INTEGER NOT NULL,
  scene TEXT NOT NULL,
  cx INTEGER NOT NULL,
  cz INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (hour, scene, cx, cz)
) WITHOUT ROWID;

CREATE TABLE hm_release (
  epoch TEXT NOT NULL,
  scene TEXT NOT NULL,
  hour INTEGER NOT NULL,
  state TEXT NOT NULL,
  cursor TEXT,
  digest TEXT,
  released_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (epoch, scene, hour)
);
CREATE INDEX idx_hm_release_expiry ON hm_release (hour) WHERE state = 'published';

CREATE TABLE hm_head (
  epoch TEXT NOT NULL,
  scene TEXT NOT NULL,
  published_through INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (epoch, scene)
);
CREATE INDEX idx_hm_head_watermark ON hm_head (epoch, published_through, scene);

CREATE TABLE hm_object (
  key TEXT PRIMARY KEY,
  etag TEXT NOT NULL,
  encoding TEXT NOT NULL,
  body BLOB NOT NULL,
  expires_at INTEGER
);
CREATE INDEX idx_hm_object_expires_at ON hm_object (expires_at);

-- An epoch owns whole UTC hours. A change during an hour takes effect at the next boundary.
CREATE TABLE hm_epoch (
  epoch TEXT PRIMARY KEY,
  starts_at INTEGER NOT NULL UNIQUE,
  min_contributors INTEGER NOT NULL CHECK (min_contributors >= 5),
  receipt_key BLOB
);

CREATE TABLE hm_day (
  epoch TEXT NOT NULL,
  scene TEXT NOT NULL,
  day INTEGER NOT NULL,
  released_count INTEGER NOT NULL,
  published_hours INTEGER NOT NULL,
  PRIMARY KEY (epoch, scene, day)
) WITHOUT ROWID;

CREATE VIEW hm_admit (hour, tag, scene, cx, cz) AS
  SELECT 0, X'', '', 0, 0 WHERE 0;

CREATE TRIGGER hm_admit_insert INSTEAD OF INSERT ON hm_admit
WHEN NOT EXISTS (SELECT 1 FROM hm_hour_state WHERE hour = NEW.hour AND sealed = 1)
 AND NOT EXISTS (SELECT 1 FROM hm_seen WHERE hour = NEW.hour AND tag = NEW.tag)
BEGIN
  INSERT INTO hm_hour_state (hour) VALUES (NEW.hour) ON CONFLICT (hour) DO NOTHING;
  INSERT INTO hm_seen (hour, tag) VALUES (NEW.hour, NEW.tag);
  INSERT INTO hm_cell (hour, scene, cx, cz, n)
    VALUES (NEW.hour, NEW.scene, NEW.cx, NEW.cz, 1)
    ON CONFLICT (hour, scene, cx, cz) DO UPDATE SET n = n + 1;
END;

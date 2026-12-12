-- Share the hour and scene across all their cells. Keep signed coordinates and
-- SQLite's full integer counts, including cells below the publication threshold.
CREATE TABLE hm_slice (
  id INTEGER PRIMARY KEY,
  hour INTEGER NOT NULL,
  scene TEXT NOT NULL,
  UNIQUE (hour, scene)
);
CREATE TABLE hm_count (
  slice INTEGER NOT NULL REFERENCES hm_slice(id),
  cx INTEGER NOT NULL,
  cz INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (slice, cx, cz)
) WITHOUT ROWID;

INSERT INTO hm_slice (hour, scene) SELECT DISTINCT hour, scene FROM hm_cell;
INSERT INTO hm_count (slice, cx, cz, n)
  SELECT s.id, c.cx, c.cz, c.n FROM hm_cell c JOIN hm_slice s USING (hour, scene);

DROP TRIGGER hm_admit_insert;
DROP TABLE hm_cell;
CREATE VIEW hm_cell AS
  SELECT s.hour, s.scene, c.cx, c.cz, c.n FROM hm_slice s JOIN hm_count c ON c.slice = s.id;

CREATE TRIGGER hm_admit_insert INSTEAD OF INSERT ON hm_admit
WHEN NOT EXISTS (SELECT 1 FROM hm_hour_state WHERE hour = NEW.hour AND sealed = 1)
 AND NOT EXISTS (SELECT 1 FROM hm_seen WHERE hour = NEW.hour AND tag = NEW.tag)
BEGIN
  INSERT INTO hm_hour_state (hour) VALUES (NEW.hour) ON CONFLICT (hour) DO NOTHING;
  INSERT INTO hm_seen (hour, tag) VALUES (NEW.hour, NEW.tag);
  INSERT INTO hm_slice (hour, scene) VALUES (NEW.hour, NEW.scene) ON CONFLICT (hour, scene) DO NOTHING;
  INSERT INTO hm_count (slice, cx, cz, n)
    VALUES ((SELECT id FROM hm_slice WHERE hour = NEW.hour AND scene = NEW.scene), NEW.cx, NEW.cz, 1)
    ON CONFLICT (slice, cx, cz) DO UPDATE SET n = n + 1;
END;

-- Keys stay independent, even when blocks and both public windows have
-- byte-identical contents. A conflicting strong validator must fail closed.
CREATE TABLE hm_payload (
  id INTEGER PRIMARY KEY,
  etag TEXT NOT NULL UNIQUE,
  body BLOB NOT NULL
);
CREATE TABLE hm_tile (
  key TEXT PRIMARY KEY,
  payload INTEGER NOT NULL REFERENCES hm_payload(id),
  encoding TEXT NOT NULL,
  expires_at INTEGER
) WITHOUT ROWID;

ALTER TABLE hm_object RENAME TO hm_object_v1;
CREATE VIEW hm_object AS
  SELECT t.key, p.etag, t.encoding, p.body, t.expires_at
    FROM hm_tile t JOIN hm_payload p ON p.id = t.payload;

CREATE TRIGGER hm_object_insert INSTEAD OF INSERT ON hm_object
WHEN NOT EXISTS (SELECT 1 FROM hm_tile WHERE key = NEW.key)
BEGIN
  INSERT INTO hm_payload (etag, body) VALUES (NEW.etag, NEW.body) ON CONFLICT (etag) DO NOTHING;
  SELECT RAISE(ABORT, 'Heatmap ETag mismatch')
    WHERE EXISTS (SELECT 1 FROM hm_payload WHERE etag = NEW.etag AND body <> NEW.body);
  INSERT INTO hm_tile (key, payload, encoding, expires_at)
    VALUES (NEW.key, (SELECT id FROM hm_payload WHERE etag = NEW.etag), NEW.encoding, NEW.expires_at);
END;

INSERT INTO hm_object (key, etag, encoding, body, expires_at)
  SELECT key, etag, encoding, body, expires_at FROM hm_object_v1;
DROP TABLE hm_object_v1;

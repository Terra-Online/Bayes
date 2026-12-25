-- Keep the historical version baseline apart from the retained daily overlap.
CREATE TABLE service_usage_baseline (
  service TEXT PRIMARY KEY,
  captured_at INTEGER NOT NULL,
  version_count INTEGER NOT NULL,
  account_count INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO service_usage_baseline
SELECT 'map_sync', unixepoch()*1000, coalesce(sum(progress_version),0), count(*)
FROM users WHERE progress_cloud_synced=1
UNION ALL
SELECT 'archive_sync', unixepoch()*1000, coalesce(sum(version),0), count(*)
FROM user_archive_progress;

CREATE TABLE service_usage_daily (
  day TEXT NOT NULL,
  service TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('retained','commit','request','stream')),
  outcome TEXT NOT NULL,
  count INTEGER NOT NULL CHECK(count>0),
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY(day, service, origin, outcome)
) WITHOUT ROWID;

-- Retention is limited. A retained changed receipt is already included in the
-- version baseline. Only unchanged receipts are additional accepted syncs.
INSERT INTO service_usage_daily
SELECT date(created_at/1000,'unixepoch'), service, 'retained',
       CASE WHEN json_extract(response_json,'$.unchanged')=1 THEN 'unchanged' ELSE 'changed' END,
       count(*), min(created_at), max(created_at)
FROM (
  SELECT 'map_sync' AS service, created_at, response_json FROM progress_sync_mutations
  UNION ALL
  SELECT 'archive_sync', created_at, response_json FROM archive_progress_sync_mutations
)
GROUP BY 1,2,4;

CREATE TRIGGER service_usage_map_sync AFTER INSERT ON progress_sync_mutations
BEGIN
  INSERT INTO service_usage_daily VALUES (
    date(NEW.created_at/1000,'unixepoch'), 'map_sync', 'commit',
    CASE WHEN json_extract(NEW.response_json,'$.unchanged')=1 THEN 'unchanged' ELSE 'changed' END,
    1, NEW.created_at, NEW.created_at)
  ON CONFLICT(day, service, origin, outcome) DO UPDATE SET
    count=count+1, first_at=min(first_at,excluded.first_at), last_at=max(last_at,excluded.last_at);
END;

CREATE TRIGGER service_usage_archive_sync AFTER INSERT ON archive_progress_sync_mutations
BEGIN
  INSERT INTO service_usage_daily VALUES (
    date(NEW.created_at/1000,'unixepoch'), 'archive_sync', 'commit',
    CASE WHEN json_extract(NEW.response_json,'$.unchanged')=1 THEN 'unchanged' ELSE 'changed' END,
    1, NEW.created_at, NEW.created_at)
  ON CONFLICT(day, service, origin, outcome) DO UPDATE SET
    count=count+1, first_at=min(first_at,excluded.first_at), last_at=max(last_at,excluded.last_at);
END;

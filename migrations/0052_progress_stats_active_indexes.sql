-- Both old and new Workers use these predicates verbatim. SQLite matches
-- partial indexes by term, so keep both spellings even though the status
-- constraint makes them equivalent. Blocked events still fence their owner.
CREATE INDEX idx_progress_stats_outbox_active_owner
  ON progress_stats_outbox(uid, id, status, created_at)
  WHERE status <> 'processed' OR status IN ('pending', 'retry', 'blocked');

-- Dispatch the oldest eligible head first without sorting the queue or
-- indexing completed receipts. The separate cleanup index stays in place.
CREATE INDEX idx_progress_stats_outbox_due
  ON progress_stats_outbox(next_attempt_at, id, uid)
  WHERE status IN ('pending', 'retry');

DROP INDEX idx_progress_stats_outbox_dispatch;
DROP INDEX idx_progress_stats_outbox_active_health;
DROP INDEX idx_progress_stats_outbox_unprocessed_user;

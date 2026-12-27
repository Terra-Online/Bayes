-- Progress sync always selects one account by id. Collection scans in rowid
-- order, and the activity trigger selects by id too. Neither lookup uses the
-- old non-unique secondary indexes, but every sync rewrites both entries.
DROP INDEX idx_users_progress_marker_index_hash;
DROP INDEX idx_users_progress_updated_at;

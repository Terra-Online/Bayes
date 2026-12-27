-- Match the moderation range predicate, including legacy SQLite timestamps
-- and ISO timestamps carrying an offset. Keep the original text for ordering.
CREATE INDEX IF NOT EXISTS idx_ugc_moderation_created
  ON ugc_submissions(julianday(created_at));

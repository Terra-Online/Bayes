-- NULL denotes a snapshot without a comment attachment, including older comments.
ALTER TABLE ugc_snapshots ADD COLUMN attachment_spoiler INTEGER
  CHECK (attachment_spoiler IS NULL OR (
    attachment_spoiler IN (0, 1) AND kind = 'comment' AND file_path IS NOT NULL
  ));

CREATE TRIGGER prevent_ugc_snapshot_spoiler_update
BEFORE UPDATE OF attachment_spoiler ON ugc_snapshots
WHEN NEW.attachment_spoiler IS NOT OLD.attachment_spoiler
BEGIN SELECT RAISE(ABORT,'snapshot content and provenance are immutable'); END;

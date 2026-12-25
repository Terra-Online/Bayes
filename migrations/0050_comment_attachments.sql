-- A bounded, ordered list is read and replaced with its immutable comment version.
-- Existing rows (including image submissions) require no backfill.
ALTER TABLE ugc_snapshots ADD COLUMN attachments TEXT
  CHECK (attachments IS NULL OR (
    kind='comment' AND json_valid(attachments) AND json_type(attachments)='array'
    AND json_array_length(attachments) BETWEEN 1 AND 10
  ));
ALTER TABLE ugc_snapshots ADD COLUMN client_request_id TEXT
  CHECK (client_request_id IS NULL OR kind='comment');

CREATE UNIQUE INDEX idx_ugc_comment_request ON ugc_snapshots(creator_user_id,client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE TRIGGER prevent_comment_attachment_update
BEFORE UPDATE OF attachments,client_request_id ON ugc_snapshots
WHEN NEW.attachments IS NOT OLD.attachments OR NEW.client_request_id IS NOT OLD.client_request_id
BEGIN SELECT RAISE(ABORT,'comment snapshots are immutable'); END;

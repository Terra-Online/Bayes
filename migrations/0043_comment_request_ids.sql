ALTER TABLE ugc_submissions ADD COLUMN client_request_id TEXT
  CHECK (client_request_id IS NULL OR kind = 'comment');
CREATE UNIQUE INDEX idx_ugc_comment_request_id ON ugc_submissions(user_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

-- Fingerprint the immutable stored file, independently of caption revisions,
-- deletion and moderation. The submission determines who may reuse it.
CREATE TABLE ugc_image_hashes (
  file_path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*')
) WITHOUT ROWID;

CREATE INDEX idx_ugc_image_hashes_digest ON ugc_image_hashes(sha256);

// Internal image read projections. Each row selects a version and its file together;
// display/filter status is derived here, never persisted on the identity.
export const publicImageSelection = `(SELECT p.*,
  CASE WHEN EXISTS (SELECT 1 FROM ugc_submission_flags f
    WHERE f.submission_id=p.id AND f.active=1) THEN 'flagged' ELSE 'active' END AS status
  FROM v_ugc_public_submissions p)`;

// Lists already count flags on their final page. Other queries need the fully
// derived status in SQL, for example when filtering visible file candidates.
const flagStatus = `WHEN EXISTS (SELECT 1 FROM ugc_submission_flags f
      WHERE f.submission_id=s.id AND f.active=1) THEN 'flagged'`;

function ownerProjection(flagCheck: string) {
  return `(SELECT s.*, r.id AS snapshot_id, r.content,
  r.file_path, r.mime_type, r.size_bytes,
  v.public_snapshot_id,
  CASE WHEN s.deleted_at IS NOT NULL
    OR r.review_status IN ('rejected','unknown') THEN 'stale'
    WHEN r.review_status IN ('pending_openai','pending_audit') THEN r.review_status
    ${flagCheck} ELSE 'active' END AS status
  FROM ugc_submissions s
  JOIN v_ugc_submission_visibility v ON v.submission_id=s.id
  JOIN ugc_snapshots r ON r.id=v.frontier_snapshot_id AND r.submission_id=s.id)`;
}

export const ownerImageSelection = ownerProjection(flagStatus);
export const ownerImageListSelection = ownerProjection("");

export interface NewImageSubmission {
  id: string;
  snapshotId: string;
  userId: string;
  markerId: string;
  poiHash: string;
  poiType: string;
  content?: string;
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface ImageReceipt {
  id: string;
  markerId: string;
  snapshotId: string;
  filePath: string;
  status: "active" | "flagged" | "pending_audit" | "pending_openai";
}

// Test and production uploads must stay separate even for requests without a
// read scope. Only a live snapshot can block a new submission.
const candidate = `FROM ugc_submissions s
  JOIN v_ugc_submission_visibility v ON v.submission_id=s.id
  JOIN ugc_snapshots r ON r.id IN (v.frontier_snapshot_id, v.public_snapshot_id)
  LEFT JOIN ugc_image_hashes h ON h.file_path=r.file_path
  WHERE s.kind='image' AND s.user_id=?1 AND s.poi_id=?2 AND s.deleted_at IS NULL
    AND r.review_status IN ('pending_openai','pending_audit','approved')
    AND (substr(r.file_path,1,6)='_test/')=(substr(?3,1,6)='_test/')`;

const matchingImage = `SELECT v.submission_id AS id, v.poi_id AS markerId, r.id AS snapshotId,
    r.file_path AS filePath, CASE
      WHEN r.review_status<>'approved' THEN r.review_status
      WHEN EXISTS (SELECT 1 FROM ugc_submission_flags f
        WHERE f.submission_id=v.submission_id AND f.active=1) THEN 'flagged'
      ELSE 'active' END AS status
  ${candidate} AND h.sha256=?4
  ORDER BY v.created_at, v.submission_id, r.revision DESC LIMIT 1`;

function identity(image: NewImageSubmission) {
  return [image.userId, image.markerId, image.filePath, image.sha256];
}

export async function lookupImage(db: D1Database, image: NewImageSubmission) {
  const [known, legacy] = await db.batch([
    db.prepare(matchingImage).bind(...identity(image)),
    db
      .prepare(`SELECT DISTINCT r.file_path AS path ${candidate}
      AND h.sha256 IS NULL AND (r.size_bytes=?4 OR r.size_bytes IS NULL)`)
      .bind(image.userId, image.markerId, image.filePath, image.sizeBytes),
  ]);
  return {
    existing: known.results[0] as ImageReceipt | undefined,
    paths: (legacy.results as { path: string }[]).map((row) => row.path),
  };
}

export async function recordImageHashes(
  db: D1Database,
  image: NewImageSubmission,
  files: { path: string; hash: string }[],
) {
  const [, match] = await db.batch([
    db
      .prepare(`INSERT OR IGNORE INTO ugc_image_hashes (file_path,sha256)
      SELECT value->>'path',value->>'hash' FROM json_each(?1)`)
      .bind(JSON.stringify(files)),
    db.prepare(matchingImage).bind(...identity(image)),
  ]);
  return match.results[0] as ImageReceipt | undefined;
}

/** Repeat the eligibility check inside the write batch so concurrent PUTs have one winner. */
export async function createPendingImage(db: D1Database, image: NewImageSubmission) {
  const createdAt = new Date().toISOString();
  const [previous] = await db.batch([
    db.prepare(matchingImage).bind(...identity(image)),
    db
      .prepare(`INSERT INTO ugc_submissions
      (id,kind,poi_id,poi_hash,poi_type,user_id,revision,created_at,updated_at)
      SELECT ?5,'image',?2,?6,?7,?1,1,?8,?8
      WHERE NOT EXISTS (SELECT 1 ${candidate} AND h.sha256=?4)`)
      .bind(...identity(image), image.id, image.poiHash, image.poiType, createdAt),
    db
      .prepare(`INSERT INTO ugc_snapshots
      (id,submission_id,kind,revision,content,file_path,mime_type,size_bytes,review_status,creator_user_id,created_at)
      SELECT ?1,id,'image',1,?3,?4,?5,?6,'pending_openai',?7,?8
      FROM ugc_submissions WHERE id=?2`)
      .bind(
        image.snapshotId,
        image.id,
        image.content ?? null,
        image.filePath,
        image.mimeType,
        image.sizeBytes,
        image.userId,
        createdAt,
      ),
    db
      .prepare(`INSERT INTO ugc_image_hashes(file_path,sha256)
      SELECT file_path,?1 FROM ugc_snapshots WHERE id=?2 AND submission_id=?3`)
      .bind(image.sha256, image.snapshotId, image.id),
  ]);
  return previous.results[0] as ImageReceipt | undefined;
}

/** Called only after delivery. A failed delivery leaves the version eligible for backfill. */
export async function markImageModerationQueued(
  db: D1Database,
  input: { submissionId: string; snapshotId: string; queuedAt: string },
): Promise<void> {
  await db
    .prepare(`UPDATE ugc_snapshots SET moderation_queued_at=?3
    WHERE id=?2 AND submission_id=?1 AND kind='image' AND review_status='pending_openai'`)
    .bind(input.submissionId, input.snapshotId, input.queuedAt)
    .run();
}

import {
  DEFAULT_MARKER_IMAGE_LIMIT,
  MAX_MARKER_IMAGE_LIMIT,
} from "@/services/ugc/contract/imageLimits";

import { bindIdList, pageMarkerIds } from "./idList";
import { ownerImageListSelection } from "./imageSelection";
import { mapCountedImage, publicImageFromRow, toCount } from "./mapper";
import type { PublicSubmissionImage, UserSubmissionImage } from "./types";

export function buildImageScopeFilters(
  payload: {
    pathPrefix?: string;
    excludePathPrefix?: string;
  },
  bindingOffset = 0,
): { clauses: string[]; bindings: string[] } {
  const clauses: string[] = [];
  const bindings: string[] = [];
  if (payload.pathPrefix) {
    bindings.push(`${escapeLikePattern(payload.pathPrefix)}/%`);
    clauses.push(`file_path LIKE ?${bindingOffset + bindings.length} ESCAPE '\\'`);
  }
  if (payload.excludePathPrefix) {
    bindings.push(`${escapeLikePattern(payload.excludePathPrefix)}/%`);
    clauses.push(`file_path NOT LIKE ?${bindingOffset + bindings.length} ESCAPE '\\'`);
  }
  return { clauses, bindings };
}

// SQL LIKE treats underscores and percent signs as wildcards; namespace names are literal.
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

// Only the earliest still-public copy takes a gallery slot. Direct links,
// votes, moderation history and private revisions keep their original IDs.
// Probe the file key first so unhashed legacy rows need no other reads.
const distinctImage = `NOT EXISTS (
  SELECT 1 FROM ugc_image_hashes h
  CROSS JOIN ugc_image_hashes same ON same.sha256=h.sha256
  CROSS JOIN v_ugc_public_submissions original ON original.file_path=same.file_path
  WHERE h.file_path=gallery.file_path AND original.kind='image'
    AND original.user_id=gallery.user_id AND original.poi_id=gallery.poi_id
    AND (substr(original.file_path,1,6)='_test/')=(substr(gallery.file_path,1,6)='_test/')
    AND (original.created_at,original.id)<(gallery.created_at,gallery.id)
)`;

// Point details and per-marker cache fills need only the first matching rows.
// With one point, equality on the indexed prefix lets SQLite stop at the limit.
// A multi-point read still ranks each partition independently.
function imagePage(
  source: "public" | "owner",
  markerIds: string[],
  scope: ReturnType<typeof buildImageScopeFilters>,
  limit: number,
) {
  const owner = source === "owner";
  const markers = bindIdList(markerIds, owner ? "?2" : "?1");
  const limitParam = `?${(owner ? 3 : 2) + scope.bindings.length}`;
  const single = markerIds.length === 1 && Number.isInteger(limit);
  const filters = ["kind = 'image'", `poi_id IN (${markers.members})`, ...scope.clauses];
  if (owner) {
    filters.push("user_id = ?1");
  }
  filters.push(
    owner ? `(snapshot_id IS NOT public_snapshot_id OR ${distinctImage})` : distinctImage,
  );
  const columns = `id, poi_id, user_id, snapshot_id, content,
                   file_path, created_at, ${owner ? "poi_hash, poi_type, status, public_snapshot_id" : "'active' AS status"}`;
  const from = `FROM ${owner ? ownerImageListSelection : "v_ugc_public_submissions"} gallery
                WHERE ${filters.join(" AND ")}`;
  if (single) {
    // All outer joins use unique user or (submission, user) keys. Keeping
    // the limit on the final query avoids a second sort of the same page.
    return {
      markerValue: markers.value,
      ranked: `ranked_images AS (SELECT ${columns} ${from})`,
      order: `ORDER BY s.created_at DESC, s.id DESC LIMIT ${limitParam}`,
    };
  }
  return {
    markerValue: markers.value,
    ranked: `ranked_images AS (
      SELECT * FROM (
        SELECT ${columns},
          ROW_NUMBER() OVER (PARTITION BY poi_id ORDER BY created_at DESC, id DESC) AS poi_rank
        ${from}
      ) WHERE poi_rank <= ${limitParam}
    )`,
    order: "ORDER BY s.poi_id ASC, s.created_at DESC, s.id DESC",
  };
}

// Both counts are indexed lookups on the selected page. Avoid materializing the
// whole candidate set again for two separate aggregate joins.
const imageListColumns = `s.id, s.poi_id, s.snapshot_id, s.content, s.file_path, s.created_at, s.status,
  (SELECT COUNT(*) FROM ugc_submission_upvotes INDEXED BY sqlite_autoindex_ugc_submission_upvotes_1
   WHERE submission_id = s.id AND active = 1) AS upvote_count,
  (SELECT COUNT(*) FROM ugc_submission_flags
   WHERE submission_id = s.id AND active = 1) AS flag_count,
  u.id AS submitter_uid,
  u.uid_number AS user_uid_number,
  u.uid_suffix AS user_uid_suffix,
  u.nickname AS user_nickname`;

type ImagePage = {
  markerId?: string;
  markerIds?: string[];
  assetBaseUrl: string;
  limit?: number;
  pathPrefix?: string;
  excludePathPrefix?: string;
};

type Gallery = ImagePage & { viewerUserId?: string };
type OwnImages = ImagePage & { userId: string; privateAssetBaseUrl: string };
type Row = Record<string, unknown>;

function imageLimit(limit?: number) {
  return Math.min(Math.max(limit ?? DEFAULT_MARKER_IMAGE_LIMIT, 1), MAX_MARKER_IMAGE_LIMIT);
}

export async function listActiveImagesByMarker(
  db: D1Database,
  payload: Gallery,
): Promise<PublicSubmissionImage[]> {
  const markerIds = pageMarkerIds(payload);
  if (markerIds.length === 0) {
    return [];
  }

  const result = await prepareGallery(db, payload, markerIds).all<Row>();
  return mapGallery(result, payload);
}

function prepareGallery(db: D1Database, payload: Gallery, markerIds: string[]) {
  const limit = imageLimit(payload.limit);
  const scope = buildImageScopeFilters(payload, 1);
  const page = imagePage("public", markerIds, scope, limit);
  const viewerBindingOffset = 2 + scope.bindings.length;
  const viewerSelect = payload.viewerUserId
    ? `,
         CASE WHEN uv.user_id IS NULL THEN 0 ELSE 1 END AS viewer_upvoted,
         CASE WHEN uf.user_id IS NULL THEN 0 ELSE 1 END AS viewer_flagged`
    : "";
  const viewerJoin = payload.viewerUserId
    ? `
       LEFT JOIN ugc_submission_upvotes uv ON uv.submission_id = s.id AND uv.user_id = ?${viewerBindingOffset + 1} AND uv.active = 1
       LEFT JOIN ugc_submission_flags uf ON uf.submission_id = s.id AND uf.user_id = ?${viewerBindingOffset + 2} AND uf.active = 1`
    : "";
  const viewerBindings = payload.viewerUserId ? [payload.viewerUserId, payload.viewerUserId] : [];
  return db
    .prepare(
      `WITH ${page.ranked}
       SELECT ${imageListColumns}${viewerSelect}
       FROM ranked_images s
       ${viewerJoin}
       LEFT JOIN users u ON u.id = s.user_id
       ${page.order}`,
    )
    .bind(page.markerValue, ...scope.bindings, limit, ...viewerBindings);
}

function mapGallery(result: D1Result<Row>, payload: Gallery) {
  return (result.results ?? []).map((row) =>
    publicImageFromRow(row, payload.assetBaseUrl, payload.viewerUserId),
  );
}

export async function listUserImagesByMarker(
  db: D1Database,
  payload: OwnImages,
): Promise<UserSubmissionImage[]> {
  const markerIds = pageMarkerIds(payload);
  if (markerIds.length === 0) {
    return [];
  }

  const result = await prepareOwnImages(db, payload, markerIds).all<Row>();
  return mapOwnImages(result, payload);
}

function prepareOwnImages(db: D1Database, payload: OwnImages, markerIds: string[]) {
  const limit = imageLimit(payload.limit);
  const scope = buildImageScopeFilters(payload, 2);
  const page = imagePage("owner", markerIds, scope, limit);

  return db
    .prepare(
      `WITH ${page.ranked}
       SELECT ${imageListColumns}, s.poi_hash, s.poi_type, s.public_snapshot_id
       FROM ranked_images s
       LEFT JOIN users u ON u.id = s.user_id
       ${page.order}`,
    )
    .bind(payload.userId, page.markerValue, ...scope.bindings, limit);
}

function mapOwnImages(result: D1Result<Row>, payload: OwnImages) {
  return (result.results ?? []).map((row) => {
    const submission = mapCountedImage(row);
    const filePath = submission.filePath ?? "";
    const assetBaseUrl =
      row.snapshot_id !== row.public_snapshot_id
        ? payload.privateAssetBaseUrl
        : payload.assetBaseUrl;
    return {
      id: submission.id,
      markerId: submission.markerId,
      poiHash: String(row.poi_hash),
      poiType: String(row.poi_type),
      snapshotId: submission.snapshotId,
      url: `${assetBaseUrl}/${filePath}`,
      filePath,
      content: submission.content,
      createdAt: submission.createdAt,
      author: submission.author,
      upvoteCount: toCount(row.upvote_count),
      flagCount: submission.flagCount,
      status: submission.status,
    };
  });
}

// Only the aggregate detail endpoint requests both fresh pages together.
// A failed read-only batch has no partial results. Split once on failure
// so the good section survives and the original per-section errors apply.
export function readDetailImagePages(db: D1Database, page: OwnImages) {
  const ids = pageMarkerIds(page);
  if (!ids.length) {
    return {
      images: Promise.resolve<PublicSubmissionImage[]>([]),
      mine: Promise.resolve<UserSubmissionImage[]>([]),
    };
  }
  const gallery = { ...page, viewerUserId: page.userId };
  const batch = async () =>
    db.batch<Row>([prepareGallery(db, gallery, ids), prepareOwnImages(db, page, ids)]);
  const rows = batch().catch(() => []);
  return {
    images: rows.then(([result]) =>
      result?.success ? mapGallery(result, gallery) : listActiveImagesByMarker(db, gallery),
    ),
    mine: rows.then(([, result]) =>
      result?.success ? mapOwnImages(result, page) : listUserImagesByMarker(db, page),
    ),
  };
}

export interface ImageViewerReaction {
  upvoted: boolean;
  flagged: boolean;
}

export async function listImageViewerReactionsByMarker(
  db: D1Database,
  payload: {
    userId: string;
    markerIds: string[];
    submissionIds: string[];
    pathPrefix?: string;
    excludePathPrefix?: string;
  },
): Promise<Map<string, ImageViewerReaction>> {
  const markerIds = pageMarkerIds(payload);
  const submissionIds = [...new Set(payload.submissionIds)];
  if (markerIds.length === 0 || submissionIds.length === 0) {
    return new Map();
  }

  const scope = buildImageScopeFilters(payload, 3);
  const markers = bindIdList(markerIds, "?2");
  const submissions = bindIdList(submissionIds, "?3");
  const filters = [
    `s.id IN (${submissions.members})`,
    `s.poi_id IN (${markers.members})`,
    "s.kind = 'image'",
    ...scope.clauses.map((clause) => `selected.${clause}`),
  ];
  // Start from the returned IDs, then authorize their selected files. Flattening
  // the public view here lets SQLite scan all images at the requested markers.
  const result = await db
    .prepare(
      `SELECT
       s.id,
       CASE WHEN u.user_id IS NULL THEN 0 ELSE 1 END AS viewer_upvoted,
       CASE WHEN f.user_id IS NULL THEN 0 ELSE 1 END AS viewer_flagged
     FROM ugc_submissions s INDEXED BY sqlite_autoindex_ugc_submissions_1
     JOIN ugc_snapshots selected ON selected.id = (
       SELECT public_snapshot_id FROM v_ugc_submission_visibility WHERE submission_id = s.id
     )
     LEFT JOIN ugc_submission_upvotes u ON u.submission_id = s.id AND u.user_id = ?1 AND u.active = 1
     LEFT JOIN ugc_submission_flags f ON f.submission_id = s.id AND f.user_id = ?1 AND f.active = 1
     WHERE ${filters.join(" AND ")}
       AND (u.user_id IS NOT NULL OR f.user_id IS NOT NULL)`,
    )
    .bind(payload.userId, markers.value, submissions.value, ...scope.bindings)
    .all<Record<string, unknown>>();

  return new Map(
    (result.results ?? []).map((row) => [
      String(row.id),
      {
        upvoted: Boolean(row.viewer_upvoted),
        flagged: Boolean(row.viewer_flagged),
      },
    ]),
  );
}

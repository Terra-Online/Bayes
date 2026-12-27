import type { PublicSubmissionImage } from "@/repositories/submission/types";

export type PreviewImage = Pick<PublicSubmissionImage, "id" | "markerId" | "url">;
type Candidate = PreviewImage & Partial<Pick<PublicSubmissionImage, "upvoteCount" | "createdAt">>;

// Match Atlos' hover selection, including UTC for unzoned SQLite timestamps.
function createdAt(value: string) {
  const raw = value.trim();
  let time: number;
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    time = new Date(n < 1e12 ? n * 1000 : n).getTime();
  } else {
    const iso = raw.replace(" ", "T");
    time = Date.parse(/([zZ]|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : iso + "Z");
  }
  return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
}

function votes(image: Candidate) {
  const count = image.upvoteCount ?? 0;
  return Number.isFinite(count) ? Math.max(0, count) : 0;
}

export function previewWinner(images: Candidate[]): PreviewImage[] {
  let previous: Candidate | undefined;
  for (const image of images) {
    if (
      !previous ||
      votes(image) > votes(previous) ||
      (votes(image) === votes(previous) &&
        createdAt(image.createdAt ?? "") < createdAt(previous.createdAt ?? ""))
    ) {
      previous = image;
    }
  }
  return previous ? [{ id: previous.id, markerId: previous.markerId, url: previous.url }] : [];
}

export function selectPreviews(
  markerIds: string[],
  images: PreviewImage[],
  failedMarkerIds?: string[],
) {
  const best = new Map<string, PreviewImage>();
  for (const image of images) {
    best.set(image.markerId, image);
  }
  const failed = failedMarkerIds && new Set(failedMarkerIds);
  return markerIds
    .filter((id) => !failed?.has(id))
    .map((markerId) => {
      const image = best.get(markerId);
      return image
        ? { markerId, imageId: image.id, url: image.url }
        : { markerId, imageId: null, url: null };
    });
}

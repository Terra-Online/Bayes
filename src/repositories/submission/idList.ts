export function pageMarkerIds(page: { markerId?: string; markerIds?: string[] }): string[] {
  const ids = page.markerIds ?? (page.markerId ? [page.markerId] : []);
  if (ids.length === 1) {
    const id = ids[0]!.trim();
    return id ? [id] : [];
  }
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, 100);
}

// One bound parameter per list. Skip both JSON conversions for ordinary
// single IDs, retaining the original encoding for arbitrary text and batches.
export function bindIdList(ids: string[], parameter: "?1" | "?2" | "?3") {
  if (ids.length === 1 && /^[a-zA-Z0-9._-]+$/.test(ids[0]!)) {
    return { members: parameter, value: ids[0]! };
  }
  return {
    members: `SELECT value FROM json_each(${parameter})`,
    value: JSON.stringify(ids),
  };
}

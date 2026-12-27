import { expect, it } from "vitest";

import { checksumProgressBitmap, encodeBase64 } from "@/services/progress/bitmap";

import {
  createCollectionAccumulator,
  createCollectionBitmapReader,
  DAY_MS,
  projectCollection,
  publishable,
} from "./aggregate";

it("checks every bitmap against the pinned checksum, canonical encoding and zero padding", async () => {
  const hash = "a".repeat(64);
  for (const size of [9, 20_001]) {
    const read = createCollectionBitmapReader(hash, size);
    const bytes = new Uint8Array(Math.ceil(size / 8));
    const checksum = () =>
      checksumProgressBitmap(bytes, {
        bitsPerPoint: 1,
        formatVersion: 1,
        markerIndexHash: hash,
        pointCount: size,
      });
    const row = {
      owner: 1,
      version: 1,
      hash,
      last_at: null,
      checksum: await checksum(),
      size,
      bits: 1,
      format: 1,
    };
    const first = await read(row, encodeBase64(bytes));
    bytes[0] = 3;
    await expect(read(row, encodeBase64(bytes))).rejects.toThrow("bitmap");
    row.checksum = await checksum();
    expect((await read(row, encodeBase64(bytes)))[0]).toBe(3);
    expect(first[0]).toBe(0);
    await expect(read(row, encodeBase64(bytes) + " ")).rejects.toThrow("bitmap");
    bytes[bytes.length - 1] = 128;
    row.checksum = await checksum();
    await expect(read(row, encodeBase64(bytes))).rejects.toThrow("bitmap");
  }
});

it("uses another standard crate anywhere in the same region, excluding the target and unrelated marks", () => {
  const group = (region: string, subregion: string, kind: string, id: string) => ({
    region,
    subregion,
    kind,
    category: "collection",
    pointIds: [id],
  });
  const acc = createCollectionAccumulator(
    [
      group("Valley", "A", "crate_i", "a"),
      group("Valley", "B", "crate_iii", "b"),
      group("Valley", "B", "crate_ii", "c"),
      group("Wuling", "C", "crate_ii", "d"),
      group("Valley", "A", "cratelocked", "e"),
      group("Valley", "A", "aurylene", "f"),
    ],
    1,
  );
  const current = projectCollection(acc.ids, acc.ids);
  // No other Valley crate. The other marks cannot qualify this account for a.
  acc.observe(current, Uint8Array.of(0b111001), null);
  // Both a and b qualify each other. c is absent from this version.
  acc.observe(projectCollection(acc.ids, ["b", "a"]), Uint8Array.of(3), null);
  // c is a miss for a and b but cannot qualify for itself.
  acc.observe(current, Uint8Array.of(4), null);
  expect(acc.finish().cohorts.regional).toEqual({
    marked: [1, 1, 0, 0, 0, 0],
    eligible: [2, 3, 1, 0, 0, 0],
  });
});

it("uses unrounded Wilson half-width even if both values round to three points", () => {
  expect(publishable(0, 0)).toBe(false);
  expect(publishable(0, 60)).toBe(false);
  expect(publishable(61, 61)).toBe(true);
  expect(publishable(0, 61)).toBe(true);
  expect(publishable(1, 61)).toBe(false);
  expect(publishable(531, 1063)).toBe(false);
  expect(publishable(532, 1064)).toBe(true);
});

it("excludes just the marked targets at the peer threshold and ignores marks outside the catalog", () => {
  const area = { region: "north", subregion: "A" };
  const now = 50 * DAY_MS;
  const acc = createCollectionAccumulator(
    [
      { ...area, category: "collection", kind: "chest", pointIds: ["a", "b", "c", "d", "e"] },
      { ...area, category: "archives", kind: "book", pointIds: ["x", "y"] },
    ],
    now,
  );
  const current = projectCollection(acc.ids, ["a", "b", "c", "d", "e", "old", "u", "v", "x", "y"]);
  const previous = projectCollection(acc.ids, ["old", "x", "e", "a"]);
  // Three chests qualify only the two misses. Four qualify all five targets.
  acc.observe(current, Uint8Array.of(0b00100111, 1), now - 30 * DAY_MS);
  acc.observe(current, Uint8Array.of(0b00011110, 3), now + 1);
  // The obsolete mark leaves this account empty. The final account lacks y.
  acc.observe(previous, Uint8Array.of(1), now);
  acc.observe(previous, Uint8Array.of(2), null);
  const result = acc.finish();
  expect(result.segments).toEqual({ empty: 1, archivesOnly: 1, otherOnly: 0, mixed: 2 });
  expect(result.cohorts).toEqual({
    all: { marked: [1, 2, 2, 1, 1, 3, 1], eligible: [4, 2, 2, 2, 4, 4, 2] },
    recent: { marked: [1, 1, 1, 0, 0, 1, 0], eligible: [2, 1, 1, 1, 2, 2, 1] },
    peers: { marked: [0, 1, 1, 1, 1, 0, 0], eligible: [1, 1, 1, 2, 2, 0, 0] },
    regional: { marked: [1, 2, 2, 1, 1, 1, 1], eligible: [2, 2, 2, 2, 2, 1, 2] },
  });
});

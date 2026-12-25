import { expect, it } from "vitest";

import { createCollectionAccumulator, projectCollection, publishable } from "./aggregate";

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

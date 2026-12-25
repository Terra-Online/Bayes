import { expect, it } from "vitest";

import { scoreCollectionForecast, partialPooling } from "./evaluation";

const groups = [
  {
    region: "north",
    subregion: "A",
    category: "collection",
    kind: "chest",
    pointIds: ["a", "b", "c", "d"],
  },
];
it("borrows from the other three consistent points without replacing the measured rates", () => {
  const counts = { marked: [10, 4, 4, 4], eligible: [10, 10, 10, 10] };
  const estimate = partialPooling(groups, counts);
  expect(estimate[0]).toBeCloseTo(50 / 110);
  expect(counts.marked[0]).toBe(10);
});
it("compares earlier forecasts by stable IDs, excluding missing and new points", () => {
  const counts = { marked: [10, 0, 5, 0], eligible: [10, 10, 10, 0] };
  const next = { marked: [2, 8, 10, 1], eligible: [10, 10, 10, 10] };
  const result = scoreCollectionForecast(
    { groups, cohorts: { all: counts, recent: counts } },
    ["b", "a", "d", "e"],
    { all: next, recent: next },
  );
  expect(result?.points).toBe(2);
  expect(result?.scores.recent.mae).toBeCloseTo(0.2);
  expect(result?.scores.recent.brier).toBeCloseTo(0.2);
  expect(result?.scores.recent.bias).toBeCloseTo(0);
});

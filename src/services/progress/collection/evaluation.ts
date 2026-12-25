import type { Cohorts, CollectionGroup, Counts } from "./aggregate";

// Same subregion and kind, excluding the target. Estimate between-point
// variance after removing binomial noise. Only used for held-out scoring.
export function partialPooling(groups: CollectionGroup[], counts: Counts) {
  const estimates: (number | null)[] = [];
  let offset = 0;
  for (const group of groups) {
    const end = offset + group.pointIds.length;
    let sum = 0,
      squares = 0,
      noise = 0,
      size = 0;
    for (let i = offset; i < end; i++) {
      const n = counts.eligible[i];
      if (n < 2) {
        continue;
      }
      const p = counts.marked[i] / n;
      sum += p;
      squares += p * p;
      noise += (p * (1 - p)) / (n - 1);
      size++;
    }
    for (let i = offset; i < end; i++) {
      const n = counts.eligible[i],
        x = counts.marked[i],
        p = n ? x / n : 0;
      const others = size - Number(n >= 2);
      if (n === 0 || others < 3) {
        estimates.push(n ? p : null);
        continue;
      }
      const mean = (sum - (n >= 2 ? p : 0)) / others;
      const variance = (squares - (n >= 2 ? p * p : 0) - others * mean * mean) / (others - 1);
      const sampling = (noise - (n >= 2 ? (p * (1 - p)) / (n - 1) : 0)) / others;
      const between = Math.max(0, variance - sampling);
      // Cap prior weight since the same accounts can mark several peers.
      const weight =
        between === 0 ? 100 : Math.max(0, Math.min(100, (mean * (1 - mean)) / between - 1));
      estimates.push((x + weight * mean) / (n + weight));
    }
    offset = end;
  }
  return estimates;
}

// The rolling 30-day benchmark also works with snapshots predating regional rates.
type ForecastCounts = Pick<Cohorts, "all" | "recent">;

export function scoreCollectionForecast(
  previous: { groups: CollectionGroup[]; cohorts: ForecastCounts },
  currentIds: string[],
  current: ForecastCounts,
) {
  const { all, recent } = previous.cohorts;
  const partial = partialPooling(previous.groups, recent);
  const oldIndex = new Map(previous.groups.flatMap((g) => g.pointIds).map((id, i) => [id, i]));
  const errors = () => ({ mae: 0, brier: 0, bias: 0 });
  const scores = { all: errors(), recent: errors(), discounted: errors(), partial: errors() };
  let points = 0;
  for (const [j, id] of currentIds.entries()) {
    const i = oldIndex.get(id);
    if (i === undefined || !recent.eligible[i] || !current.recent.eligible[j]) {
      continue;
    }
    points++;
    const observed = current.recent.marked[j] / current.recent.eligible[j];
    function accumulate(score: ReturnType<typeof errors>, estimate: number) {
      score.mae += Math.abs(estimate - observed);
      score.brier += observed * (1 - estimate) ** 2 + (1 - observed) * estimate ** 2;
      score.bias += estimate - observed;
    }
    accumulate(scores.all, all.marked[i] / all.eligible[i]);
    accumulate(scores.recent, recent.marked[i] / recent.eligible[i]);
    accumulate(
      scores.discounted,
      (0.5 + 0.9 * recent.marked[i] + 0.1 * all.marked[i]) /
        (1 + 0.9 * recent.eligible[i] + 0.1 * all.eligible[i]),
    );
    accumulate(scores.partial, partial[i]!);
  }
  if (!points) {
    return null;
  }
  for (const score of Object.values(scores)) {
    score.mae /= points;
    score.brier /= points;
    score.bias /= points;
  }
  return { points, scores };
}

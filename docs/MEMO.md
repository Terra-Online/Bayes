# Collection rate decision memo

## 2026-12-25 · Restore single-manifest rates in Atlos

Atlos commit `ef493607` restores the display from `932eda67`, including the
compact heatmap switch and its conditional terms notice. For each point,
decode its count from `GET /progress/v1/stats?markerIndexHash=…` in the active
index's ID order, then divide by that index's sample size. Show the original
percentage and OEM Cloud tooltip. Do not mix manifests or substitute a
conditional denominator when data is missing.

This measures saved marks among accounts in one index. It cannot establish
in-game completion or represent everyone who plays. The group changes with
new indices and sync activity. The mean of the 265 Valley IV storage crate
percentages was 32.54% with 481 accounts before the experiments and 31.50%
with 510 accounts after rollback. These observations are checks on the
calculation, never targets for tuning.

## Display experiments put aside

Figures below are observations from 2026-12-25. Times are UTC+8. Different
cutoffs have different account counts.

| Experiment | Observation and reason to put it aside |
| --- | --- |
| Pool all compatible manifests | At 14:29, the snapshot covered 5,932 accounts and 5,625 points. An independent bitmap scan agreed on every numerator and denominator. In the afternoon comparison the Valley crate mean was 16.45%. Of 5,936 accounts, 2,263 had archive marks only in the two main regions. Including selective users as misses for crates changes the question even with accurate counts. |
| Activity and return models | Earlier July and October reviews had too little longitudinal evidence to infer how inactive accounts would return. In 20 repeats of five-fold validation against recent accounts, the direct 30-day estimate had mean absolute error of about 1.54 percentage points and a robust historical mixture about 1.56. Same-period splits cannot establish future accuracy. Leave historical weighting, pooling and return adjustments out of the display. |
| Region and family eligibility | At 17:18, requiring another same-family mark in the region excluded the target from its own eligibility test. Crate tiers shared eligibility only. Every point still had its own count. With a 95% Wilson half-width limit of three percentage points, 3,273 of 5,625 points qualified. Means were 59.16% in Valley IV and 46.32% in Wuling for storage crates. None of the 479 wooden boxes or 1,011 ES points qualified. This describes a selected group and drops too much of the map. |
| Tier-specific eligibility and normalization | Restricting eligibility to the same tier widened the Valley medium crate range from about 13.8 to 15.1 percentage points with unchanged ranking. Nearly half of Valley crate users marked at least 90% of the crates. Neither a forced 50-point spread nor a percentile rank measures collection probability. |
| Interval tooltip | Wilson limits can be asymmetric. The experiment displayed separate upper and lower deviations from the rounded percentage. The original tooltip is restored without intervals or a precision gate. |

## Data to keep

- Keep [daily evidence, cohort snapshots and evaluation jobs](progress-collection.md)
  and [service usage counters](service-usage.md) running. Bayes continues to
  serve the experimental endpoint independently of Atlos.
- Retain committed marker changes in `progress_snapshots` while the account
  exists. The most recent 50, including the current state, are available for
  listing, preview and restore. Account deletion still cascades. Some earlier
  versions were already pruned. Monitor storage growth as changes accumulate.
- Compare forecasts with later observations at 7, 30 and 90 days, tracking
  coverage and error by region and type. A return after 30 days without sync
  measures renewed sync activity only. Revisit the display after complete
  follow-up windows support a comparison with the single-manifest baseline.

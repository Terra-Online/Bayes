# Community collection rates

## Published measure

`GET /progress/v1/collection-rates` returns a versioned snapshot. Each row in
`points` is `[pointId, marked, eligible]`. The public rate is the exact fraction
`marked / eligible` for that row. Retain the integer counts until presentation.
Atlos rounds once to tenths of a percent and distinguishes a nonzero or
non-unanimous fraction from an exact endpoint. Only the tooltip stacks the
upper and lower deviations from the displayed percentage, in percentage points.
Compute both 95% Wilson limits separately and round them outwards before
subtracting. Use one decimal place normally, two within 1 percentage point
of an endpoint and three within 0.1 percentage points.

The public cohort `region-family-v1` measures marking among accounts that
use that type in that region. Each account contributes at most once using
its current saved map bitmap. Its source manifest must contain the target,
and it must mark at least one **other** point of the same family in that
region. Standard storage crates (I, II and III) share a family. Archives
share a family. Other kinds remain distinct, including locked and surprise
crates. Use the parent map from Atlos, so activity in another subregion of the
same map qualifies, while another map does not.

This is a conditional proportion. Users who marked only the target are
excluded from both its numerator and denominator. An account that marked only
crate A can count as a miss for crate B. A family with just one point has no
eligible users. Missing IDs have no observation. Never add retained
successes alone, infer negatives for absent IDs, count older versions again,
or add the legacy per-manifest statistics. An account can use a feature
selectively. A saved mark measures OEM Cloud behavior. Gameplay, reachability,
chapter access and player population prevalence remain unknown.

Publish only when the actual unrounded 95% Wilson half-width is at most
0.03 (three percentage points). The wire field `minimumEligible` is a
necessary floor of 61, where even an endpoint can first pass. A 50% rate
needs 1,064 accounts. Suppress rows that fail, without substituting the
unfiltered rate. Test the half-width before rounding either endpoint.
For an interval use Wilson with z = 1.959963984540054, p = marked / n,
center = (marked + z²/2)/(n + z²) and half-width =
z sqrt(n p (1-p) + z²/4)/(n + z²). Intervals describe sampling variation
under that assumption. They cannot correct self-selection or missing marks.

## Source and release

1. Run `pnpm run coverage-manifest:update` in Bayes against the asset-complete
   sibling Atlos checkout whenever markers or upload eligibility change.
   `collectionGroups` follows collection, archives and exploration on every map.
   The moderation report still has its own VL/WL scope. Do not reuse an ID after
   a semantic change. Catalog identity is SHA-256 over the ordered groups.
2. Apply `0048_progress_collection.sql` before the Worker. Receipt triggers
   start immediately, including during the rollout. Keep the scheduled jobs
   and progress endpoints unlocked. The existing minute cron checks freshness,
   rebuilding every 30 minutes, with another attempt next minute after a conflict.
3. Verify the first public snapshot before publishing Atlos. Compare the actual
   ID set and both integer counts to a fresh bitmap scan at the same revision.
   Keep the per-manifest `/stats` endpoint available for older clients. A new
   client with missing data shows an unavailable value and never substitutes
   the legacy denominator.

## Data dictionary

All tables use the prefix `progress_collection_`. Dates are UTC, times ending
in `_at` and `as_of` are server Unix milliseconds. The public wire format uses
camelCase. Source client timestamps never determine recency.

| Suffix | Key | Meaning |
| --- | --- | --- |
| clock | id = 1 | Start of complete capture and revision fence. Sync receipts and synced-account deletion advance it. |
| exposure | uid, marker_index_hash | Earliest and latest proven observations from retained events and receipts. A baseline membership can have unknown times. |
| activity | uid, day | Accepted syncs including no-ops. Detailed data includes changed versions, additions, removals, imports, restores and closing total when available. |
| catalogs | catalog_hash | Immutable order, subregion, category, kind, point IDs and first source commit for this catalog. |
| snapshots | day | Latest successful aggregate of that UTC day. Past days remain available for evaluation. |

`sync_count - detailed_count` counts backfilled receipts without reliable
change-level details. The 45-day outbox also establishes manifest observations
outside the 30-day receipt window. It does not establish full activity history.
Account deletion cascades to both personal tables. No extra per-account bitmap,
coordinates, game identity or recovery versions are copied. Daily aggregates
and membership/activity summaries survive cleanup of short-lived receipts.

`public_json` alone is publicly readable. `cohorts_json` stores marked and
eligible arrays in the exact flattened order of the matching catalog.
`regional` is the public cohort before precision filtering. Historical
snapshots without this field used `all` with a fixed floor of 2,401.
`all` keeps the original account population. `recent` uses a rolling 30-day server receipt
window. `peers` requires at least three **other** marked points of the same
category in the same subregion. This is an exploratory behavior filter.
`diagnostics_json` separates empty, archives-only, other-only and mixed users
within the catalog, and reports sample availability and prospective scores.

## Evaluation and recovery

At 7, 30 and 90 UTC date offsets, score the previous day's stored estimates
for that offset against today's recent rates by shared ID. The four comparisons
use all accounts, recent accounts, a 10% history discount with Jeffreys baseline
and leave-one-point-out partial pooling within subregion and kind. Scores are
point-weighted MAE, signed bias (forecast minus observed) and Brier loss in
fraction units. Snapshots contain the actual two cutoffs. Overlapping users and
rolling windows imply correlated results. No experiment changes public counts.

For each horizon, the return cohort starts after a recorded sync day followed
by 30 full UTC days without sync. Count the first subsequent sync in the next
7, 30 or 90 completed days. Wait for complete post-deployment observation.
Missing series are unavailable. Zero returns require a positive denominator
to report a percentage. Return to sync does not establish a return to the game.

```sql
SELECT day, datetime(as_of/1000,'unixepoch') AS captured_utc,
       revision, accounts, recent_accounts, catalog_hash, diagnostics_json
FROM progress_collection_snapshots ORDER BY day DESC LIMIT 8;
```

The publisher validates source hashes, metadata, bitmap length, padding and
checksums. One transaction pins versions, checksums and activity times. If an
account syncs during pagination, use the pinned version from the existing
recovery history. An expired version, concurrent account deletion or newer
published cutoff discards the candidate. A malformed source fails closed. The public read
uses a 60-second cache and returns 503 without caching when the snapshot is
missing or over two hours old. Check scheduler logs, locks, revision churn and
catalog generation first. Repair the source and let the next cron rebuild.
Never reset a user's progress to clear a publication error.

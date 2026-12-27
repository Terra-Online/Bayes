# Operations and deployment

These commands are for maintainers or contributors operating their own installation.
Repository configuration names existing OEM resources; provision and configure
your own resources before deploying a fork.

## Resources and configuration

[`wrangler.toml`](../wrangler.toml) declares primary D1 (`DB`), dedicated heatmap
D1 (`HEATMAP_DB`), R2 (`UGC_BUCKET`), KV (`OEM_KV`), Durable Objects,
the image transcoder, rate-limit bindings, mail,
three queue producers/consumers and their dead-letter queues, and a one-minute
cron. Logpush archives requests and errors to private R2. The legacy Tail Worker
and its `OEM_ERR` D1 are retained separately, with no backend Tail subscription.

Review custom domains, resource IDs/names, queue names,
and environment bindings for your installation.

Keep a deployment-specific secrets file separate from local values and inspect
which feature locks are intended to be active.

## Deployment sequence

The deployment script is [`scripts/deploy-with-dev-vars.sh`](../scripts/deploy-with-dev-vars.sh).
The normal command performs these steps:

1. Validate required secrets, including configured OAuth providers and email settings.
2. Run `pnpm run check`.
3. Refuse a `BETTER_AUTH_URL` containing localhost or `127.0.0.1`.
4. Optionally apply WAF rules.
5. Apply remote D1 migrations to `DB` and then `HEATMAP_DB`.
6. Deploy `oem-backend` with the secrets file and `--keep-vars`.

```sh
DEPLOY_VARS_FILE=.production.vars pnpm run deploy
```

The secrets file defaults to `.dev.vars` if `DEPLOY_VARS_FILE` is absent. A full
deployment updates the backend Worker and both databases in separate steps.
Review migration compatibility and recovery before running it.

`.production.vars` is an illustrative filename, not an automatically ignored
one. Keep it outside the checkout, or add your chosen filename to `.git/info/exclude`.

## Separate operations

| Command | Effect |
| --- | --- |
| `pnpm run db:migrate:local` | Apply backend migrations to local D1 |
| `pnpm run db:migrate:remote` | Apply backend migrations to remote D1 |
| `pnpm run db:heatmap:migrate:local` | Apply heatmap migrations to local `HEATMAP_DB` |
| `pnpm run db:heatmap:migrate:remote` | Apply heatmap migrations to remote `HEATMAP_DB` |
| `pnpm run deploy:raw` | Deploy backend directly, skipping wrapper checks and migrations |

### Legacy logger maintenance

The retained `oem-errogger` Worker and `OEM-ERR` database are outside normal
releases. Backend configuration explicitly clears Tail subscriptions on deployment;
new logs are archived by Logpush. Retaining the Worker also retains its existing
daily cleanup cron, so historical D1 rows still expire after 120 days.

For deliberate logger-only deployment, use `pnpm run deploy:logger`. The equivalent wrapper
invocation is `pnpm run deploy -- --logger-only`. Use `pnpm run logger:deploy:raw`
only when deliberately handling checks and migrations separately. Logger database
commands are defined in [package.json](../package.json).

## Runtime validation

After a release, verify the health endpoint and the affected feature with the
appropriate credentials. Check feature locks and queue consumers if mutations
succeed but background processing does not complete.

Use request IDs to correlate failures. The
[logging guide](../oem-logger/README.md) documents Logpush archives and legacy D1 queries.
For performance work, compare versioned windows with comparable traffic and
outcomes. CPU, wall time, SQL rows read, cache misses, and long-lived WebSockets
measure different things. An old observation report is not release acceptance.

For a Worker-only canary, compare the bundle produced with `--minify` and the
previous release using the same request contracts, including OpenAPI. Use
`wrangler versions upload --keep-vars --minify` through the project package
manager and verify the uploaded bindings before assigning traffic. Check the
current deployment again before changing the percentage. A version change
does not roll back D1 indexes or the zone allowlist.

Separate client cancellations from errors that reached the client. A canceled
locator request can have a 503 in the application log and an aborted transport
with status zero in the event log. Correlate the two by request ID. When
using the Analytics SQL API, `count()` and `sum(rowsWritten)` on the sampled D1
dataset already include sampling weights. Apply `sampleInterval` only once
when aggregating raw events yourself.

## Progress index changes

Migration 0052 keeps the queue's two equivalent active-status predicates in one
partial index. Check dispatch, blocked predecessors, queue health and cleanup
plans if either predicate changes. Migration 0053 retires two non-unique user
indexes. Progress reads and writes use the account ID, and the collection scan
uses rowid order. If new reporting work needs to filter by manifest hash or
update time, re-evaluate the two index definitions in migration 0016 against
the additional write cost per sync.

## Progress stats storage rollout

Keep `PROGRESS_STATS_DELTA_WRITES` unset for the reader release. This version
can recover both full v2 snapshots and pending counter updates. Only set it
to `1` after the rollback version also supports both formats. Small datasets
and changes touching more than 64 counters use a full checkpoint.

On a busy object, a transaction can store the changed counter values in the
dirty record with its event receipt and expiry. The regular alarm publishes
the full D1 snapshot and then checkpoints the object atomically. An isolated
event per flush can cost more than a full write. Compare writes per flush,
recovery reads and CPU before enabling this for production. Reducing the
serialized byte count alone does not establish a reduction in billed writes.

To stop new deltas, unset the switch on a delta-aware version. Pending values
are still read, and the next full write or successful maintenance flush
incorporates them. Do not downgrade to a reader that only understands the
boolean dirty flag while any pending counter records remain.

## Point image deduplication (0054)

Apply `0054_ugc_image_hashes.sql` before the Worker that uses these hashes.
New submissions record the SHA-256 of the stored object in the same D1
transaction as the image. Uploads also check legacy files of matching or
unknown size for the same author, marker and production or test namespace.
Deleted, rejected and unknown submissions do not block a new upload.

To populate the historical production gallery before the new v4 image caches
fill, generate a local SQL file from the public images with equal sizes for
the same author and point. Run from the Bayes root.

```sh
mkdir -p .cache
node scripts/prepare-image-hash-backfill.mjs --remote > .cache/ugc-image-hashes.sql
```

The generator only reads production. Inspect the generated file before
applying it to the same database. It adds missing hashes for unchanged,
still-public snapshots. Run it before switching traffic. If run after rollout,
invalidate the affected markers in both KV and Workers Cache. The gallery
keeps the earliest available copy. All submission IDs, direct links, votes
and review histories remain independent. Rolling back to the previous Worker
can leave the additive table in place.

## UGC query migration

1. Deploy the dual routes and allow `/ugc/v1` in the WAF on both API hosts
   before enabling clients. Keep `/uploads/v1` allowed. This change requires
   no schema migration. Check any other pending migrations separately.
2. Compare the [six GET pairs](client-integration.md#public-content-and-contributions)
   on both hosts. Verify anonymous and signed-in content, cache headers,
   preflight and errors. A new prefix returning 403 or 404 on a known public
   list needs investigation before switching clients. Production docs can
   stay disabled.
3. Stage the Talos build with `VITE_UGC_READS=1` and short-link previews
   separately with the `UGC_READS=1` Worker binding. Both default to legacy
   reads. Roll back the affected client first, leaving both prefixes served
   for cached builds. Migrate iOS and the demo importer independently.
4. Evaluate `detail` and `previews` separately. Compare time to first usable
   image and comment, CPU and spans per point view, partial failures and
   preview selection. The preview endpoint still uses the per-marker cache.

For each host and client family, compare GET counts and outcomes for the six
exact pairs in Worker logs. Split list, mine and single-ID reads. Exclude
files, attachments, translations, writes and preflights. Track the two new
operations separately. A quiet window with missing logs is inconclusive.

We recommend keeping the six legacy GETs for at least 60 days after
the last supported client family ships the new reads. Before proposing
retirement, check for 14 consecutive days without supported clients on the
old reads, investigate unattributed traffic and confirm rollback builds no
longer depend on them. There is no automatic expiry or fixed sunset date.
Retire only those six GETs in a separate release. Writes and assets still
require the original prefix.

## Notification inbox cutover (0041–0042)

This schema change requires a paused, drained deployment. Stop UGC mutations,
moderation consumers, incoming Discord feedback replies and notification
traffic, wait for in-flight work, and back up D1 before applying migrations.
Ensure `0040_unified_users.sql` has been applied, then apply
`0041_ugc_event_facts.sql` and `0042_notification_inbox.sql` in order, deploy
the matching Worker code, and restore traffic. Old code cannot run against
the new schema.

Identify applied migrations by full filename. `0041_feedback_threads.sql`
and `0042_feedback_tickets.sql` retain their production names and can already
be present when the inbox cutover starts.
Do not roll back to the old Worker after applying the migrations; restore the
backup during a maintenance window if rollback is required.

Migration 0042 splits every saved message into an inbox entry, retains the parent
ID for its first child, inherits its read state, keeps cards without children,
and rebuilds unread counters. Unread totals can increase. It aborts on orphaned
messages or identity/deduplication collisions instead of silently losing history.
Source cutover positions exclude existing audits from fresh collection. Verify
`PRAGMA foreign_key_check`, inbox row counts against old message/card counts, and
unread counter sums before restoring traffic. Existing saved pagination cursors
should be discarded and clients should refresh from the first page.

No production migration or deployment is performed by the refactor itself.

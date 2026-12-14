# Community Footprint Heatmap v1

Ingestion and publication are off by default. Once Bayes accepts a contribution,
it keeps the heatmap records indefinitely. Public time windows only limit what
the API serves.

## Account preference

Use an authenticated session for `GET /locator/heatmap-preference` and
`PUT /locator/heatmap-preference`. An account with no saved preference receives
`{ "enabled": true, "revision": 0, "noticeVersion": "heatmap-v1" }` by default.
The account default (`HEATMAP_DEFAULT_ENABLED`) is independent of the Worker's
ingestion switch. An enabled preference alone cannot start collection.
Preferences apply to the account across role selections and locator tabs.

Add `?includeUid=1` to the GET request to receive the signed-in account's
public `uid`. Check it against the account shown in the client, then send it as
`expectedUid` with `enabled`, the latest `revision` and optional `noticeVersion`
in the PUT body. A successful write returns the incremented revision and
`changedAt` in UTC. Older clients can omit `expectedUid`. They lose protection
against account changes because different accounts can have the same revision.

- A mismatched `expectedUid` returns `409 HEATMAP_ACCOUNT_MISMATCH` without
  preference details. Refresh the session and preference before accepting
  another choice.
- A stale revision returns `409 HEATMAP_PREFERENCE_CONFLICT` with the current
  preference in `details`.

`POST /locator/agree-policy` also accepts `heatmapEnabled`, `heatmapRevision`, and
`noticeVersion`. To save a choice after upstream agreement, send both
`heatmapEnabled` and the preference revision last read. A stale revision returns
`409 HEATMAP_PREFERENCE_CONFLICT`. Omitting `heatmapEnabled` preserves the saved
preference, even with a notice version. Use the separate PUT for an
`expectedUid` check on the preference write.

Use `heatmap=0` on `/locator/position` or `/locator/position-stream` to veto
collection for that request. A socket ticket minted by a vetoed position request
carries that veto through connection and upstream reconnects. An already
connected socket checks the account preference and the active binding on each
candidate admission. Observation timestamps earlier than an updated preference
are ineligible. The preference check is on primary D1, immediately before
writing to the other database. An admission already authorized when a preference
changes can finish in flight. Opting out stops future contributions and leaves
previous contributions and their effects on aggregates intact.

## Storage and privacy

Primary D1 (`DB`) stores the current `heatmap_preference` by internal account ID.
Saving a choice updates that row. Deleting the account cascades to its preference.
The dedicated `HEATMAP_DB` has no account foreign key and stores neither plaintext
account IDs nor raw live coordinates.

Bayes keeps all seven kinds of heatmap records indefinitely,
including those from previous policy epochs. Counters and publication state
continue to update in place.

| Table or view | Data kept indefinitely |
| --- | --- |
| `hm_seen` | Private deduplication receipts. Each row contains only a UTC hour and the first 16 bytes of an HMAC-SHA-256 tag over the epoch, hour, scene, cell and internal account ID. |
| `hm_cell` | Private hourly counts by scene and 2 m grid cell, including counts below the publication threshold. An account counts once per cell per hour. |
| `hm_hour_state` | Hour, seal flag and sealing time. Sealing prevents further admissions. |
| `hm_epoch` | Policy epoch, start hour, contributor threshold and receipt key fingerprint. Ingestion fills in a missing fingerprint. |
| `hm_release` | Checkpoints for each epoch, scene and hour. The publisher updates the cursor, digest and state through `writing`, `ready` and `published`. |
| `hm_head` | The publication watermark and generation for each epoch and scene. Both advance as releases complete. |
| `hm_object` | Encoded tile bodies, keys, ETags and encodings for internal time blocks and all preset snapshots, including superseded ones. |

`hm_admit` is a view. Its insert trigger checks the seal and receipt, records a
new tag and increments the cell counter atomically.

Migration `0002_compact_heatmap.sql` shares each hour and scene in `hm_slice`.
The `hm_cell` view joins those identifiers to the signed coordinates and exact
counts in `hm_count`. The `hm_object` view joins independent `hm_tile` keys to
immutable bytes in `hm_payload`. Equal ETags must also have identical bytes.
Each key keeps its own encoding and legacy deadline. Public reads still fetch
the complete pre-encoded body in one query. R2 stores each object independently.

Treat receipts as sensitive. Anyone with access to the tags, receipt secret
and a candidate internal account ID can test for a visit to a particular cell
and hour. Restrict access to the database and secret, and disclose indefinite
retention when explaining the contribution switch. Plan for continued growth
in receipts, hourly cells, checkpoints and tile versions. Monitor database
size and object storage against capacity and cost limits.

## Anonymous reads

| Operation | Contract |
| --- | --- |
| `GET /locator/heatmap` | Send `scene` and optionally `window=current\|120d\|all`. The default is `current`. All three windows end at the latest published UTC hour. An unsupported scene or window returns `422 HEATMAP_RANGE_INVALID`. |
| `GET /locator/heatmap/v1/:epoch/:scene/*` | Substitute `{lod}`, `{tx}`, and `{tz}` in the manifest's `tileUrl`. A nonempty tile returns `200`. A published empty tile returns `204`. Invalid, unpublished or no longer accessible tiles return `404`. A matching `If-None-Match` returns `304`. |

The manifest includes the scene and grid metadata, requested `from` and `to`,
`publishedThrough`, `detailFrom`, and up to one entry in `blocks`.
That entry describes a precomputed set of tiles. The first manifest for a
scene has null time fields and an empty `blocks` array until publication. When
`HEATMAP_VERSION_START` is at or after `publishedThrough`, the `current`
manifest keeps `publishedThrough` and `detailFrom` populated while returning
`from: null`, `to: null`, and an empty `blocks` array.

A tile key ends in `p/{window}/{publishedThroughHour}/0/{tx}/{tz}.hm`.
Bayes applies the contributor threshold to each hourly cell before summing
counts. The same account can count in multiple hours. All windows end at
`publishedThrough` (exclusive). The `120d` window starts at `detailFrom` and
covers up to 2,880 published hours. The `current` window starts at
`HEATMAP_VERSION_START` (floored to a UTC hour and clamped to the policy epoch
start, falling back to the epoch start when unset). The `all` window starts at
the beginning of the current policy epoch. Internal block tiles are private.

The latest snapshot for each scene in the current epoch stays accessible even
if publication pauses. A superseded snapshot or a snapshot from a previous
epoch is accessible only until **48 hours after its own `publishedThrough`**.
Replacing a snapshot does not restart that clock. After the cutoff, the API
returns `404` and keeps the stored objects intact. Manifests use
`Cache-Control: public, max-age=60, s-maxage=300`. CORS exposes `ETag` and
accepts `If-None-Match`.

## Tile grid and encoding

Use live locator game coordinates. Each floor uses a 2 m by 2 m horizontal
grid, with `cx = floor(x / 2)` and `cz = floor(z / 2)`. Tiles are 256 by
256 cells and cover 512 m on each side. The tile coordinates are
`tx = floor(cx / 256)` and `tz = floor(cz / 256)`. Use a positive remainder
for each local offset, `((c % 256) + 256) % 256`. The payload index is
`lz * 256 + lx`. Game X increases within a row and game Z increases between
rows.

| Byte offset | Encoding |
| --- | --- |
| 0–3 | ASCII `HM01` |
| 4 | Grid version `2` |
| 5 | Unsigned count width, `4` or `8` bytes |
| 6–7 | Little-endian flags, currently zero |
| 8 onward | Exactly 65,536 little-endian unsigned counts in row-major order |

The decoded body is 262,152 or 524,296 bytes. Use BigInt for 8-byte counts.
A nonempty tile with a smaller gzip representation carries
`Content-Encoding: gzip`. The browser decodes that HTTP encoding before
`Response.arrayBuffer()`. The strong ETag is a quoted, lowercase SHA-256 hex
digest of the stored wire representation.

## Scene and floor keys

Use the level ID for floor zero and append `.f<tier>` for other floors.
The frozen registry derives outdoor bounds and fallback subregions from Atlos
planar map data, applies the locator transforms, and uses the exact ordered
floor volumes from the Atlos Layers generator. Dijiang and the weekly raid use
the envelope of the authored planar tile coverage. Dijiang's `base01_lv001`
tile coordinates are in the live locator frame. The Atlos Layers rotation
to the native Dijiang 3D scene is `(x, y, z) → (-z, y, x)`.

| Level ID | Atlos subregion | Valid floors |
| --- | --- | --- |
| `base01_lv001` | DJ_1 | 0 |
| `dung01_wrdg001` | ES_1 | −3 to 1 |
| `indie_dg005` | WL_2 | 0 |
| `indie_dg007` | WL_4 | 0 to 4 |
| `indie_dg016` | WL_16 | −1 to 1 |
| `map01_lv001` | VL_1 | −2 to 2 |
| `map01_lv002` | VL_2 | −1, 0 |
| `map01_lv003` | VL_3 | −2 to 0 |
| `map01_lv005` | VL_5 | −1 to 1 |
| `map01_lv006` | VL_6 | −1 to 2 |
| `map01_lv007` | VL_7 | −1 to 1 |
| `map02_lv001` | WL_1 | 0 |
| `map02_lv002` | WL_2 | −4 to 1 |
| `map02_lv003` | WL_3 | −1 to 2 |
| `map02_lv004` | WL_4 | −1, 0 |
| `map02_lv005` | WL_5 | −2 to 0 |
| `map02_lv006` | WL_6 | 0 |
| `map02_lv007` | WL_7 | −1, 0 |
| `map02_lv008` | WL_8 | −2 to 0 |
| `map02_lv009` | WL_9 | −2 to 1 |
| `map02_lv010` | WL_10 | −1 to 2 |
| `map02_lv011` | WL_11 | 0 to 6 |

The manifest's canonical map ID is `map01`, `map02`, `base01`, or `dung01`
for those level families. The three independent scenes use their full level
IDs as map IDs.

## Runtime configuration and rollout

1. Check the effective flags before deployment because the deployment script
   uses `--keep-vars`. Keep `HEATMAP_INGEST_ENABLED` and `HEATMAP_PUBLISH_ENABLED`
   at their default of `false` during setup. When upgrading, stop older Workers
   from running heatmap maintenance. They can delete records even with
   publication disabled.
2. Apply the primary `DB` migrations, including `0044_heatmap_preference.sql`,
   then the separate `HEATMAP_DB` migrations starting with `0001_heatmap_init.sql`.
   Apply `0002_compact_heatmap.sql` with publication stopped. On populated
   databases, verify a backup and allow space for both representations during
   the transaction. Old publishers cannot upsert into the new object view.
   Keep publication paused on rollback until a compatible writer is active.
   The normal deployment script does both before deploying the Worker. Locally,
   run `pnpm run db:migrate:local` then `pnpm run db:heatmap:migrate:local`.
3. Deploy Bayes before clients rely on its account checks. Then deploy and
   verify the Atlos contribution switch and retention notice before enabling
   ingestion. Ingestion also requires `HEATMAP_RECEIPT_SECRET`.

The current Worker ignores the former `HEATMAP_RECEIPT_TTL_HOURS` and
`HEATMAP_COUNTER_TTL_HOURS` settings. Existing `hm_object.expires_at` values and
legacy R2 `expiresAt` metadata have no effect on storage or access. New D1 objects
leave the column null. Upgrading cannot restore records already deleted.

Set `LOCK_SCHEDULED_JOBS=false` for local scheduled work. The scheduler seals
closed hours after a five-minute grace period by default, even when publication
is disabled. Enabling publication also builds tiles and advances checkpoints.
`HEATMAP_POLICY_EPOCH` defaults to `v2`. `HEATMAP_VERSION_START` accepts an
ISO-8601 UTC timestamp or date (e.g. `2026-12-15T04:00:00Z`), floored to a UTC
hour, as the start of the `current` window; when unset, `current` starts at
the policy epoch start. Changing `HEATMAP_VERSION_START` retroactively takes
effect on the next published hour, and setting it at or after
`publishedThrough` causes `current` manifests to return `blocks: []`. The
per-epoch threshold defaults to five. Keep the receipt key fixed within an epoch.
Switching to a new epoch restarts collection at the next UTC hour, leaving a gap
until that boundary. The new epoch's manifests stay empty until publication catches up.

Tiles use D1 by default. Before binding `R2_HEATMAP`, copy and verify the full
object set, including internal blocks and older snapshots, with keys, bodies,
`etag` and `encoding` preserved. Keep automatic expiration rules off for these
objects. The R2 adapter reads directly from the bucket without a D1 fallback.

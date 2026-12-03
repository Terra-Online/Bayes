# Community Footprint Heatmap v1

## Account preference

Use an authenticated session for `GET /locator/heatmap-preference` and
`PUT /locator/heatmap-preference`. An account with no saved preference receives
`{ "enabled": true, "revision": 0, "noticeVersion": "heatmap-v1" }` by default.
Send `{ enabled, revision, noticeVersion? }` to update it. The returned object
includes `changedAt` in UTC and the incremented revision. A stale revision
returns `409 HEATMAP_PREFERENCE_CONFLICT` with the current object in `details`.
Preferences apply to the account across role selections and locator tabs.

`POST /locator/agree-policy` also accepts `heatmapEnabled`, `heatmapRevision`, and
`noticeVersion`. To save a choice after upstream agreement, send both
`heatmapEnabled` and the preference revision last read. A stale revision returns
`409 HEATMAP_PREFERENCE_CONFLICT`.
Omitting it preserves the saved preference, including when a notice version
is supplied by itself.

Use `heatmap=0` on `/locator/position` or `/locator/position-stream` to veto
collection for that request. A socket ticket minted by a vetoed position request
carries that veto through connection and upstream reconnects. An already
connected socket checks the account preference and the active binding on each
candidate admission. Observation timestamps earlier than an updated preference
are ineligible. The preference check is on primary D1, immediately before
writing to the other database. An admission already authorized when a preference
changes can finish in flight.

## Anonymous reads

| Operation | Contract |
| --- | --- |
| `GET /locator/heatmap` | Send `scene` and either `window=24h\|7d\|30d\|all` or both `from` and `to`. Use half-open whole UTC hours, for example `2026-12-02T08:00:00.000Z`. A `422 HEATMAP_RANGE_INVALID` includes `details.publishedThrough` and `details.detailFrom`. |
| `GET /locator/heatmap/days` | Send `scene`, inclusive `from` and exclusive `to` as `YYYY-MM-DD`. The range can contain up to 91 UTC days. Each item is `{ date, releasedCount, publishedHours, complete }`. Totals count the published hours still eligible for custom ranges. A zero count means those hours have no released activity. A null count means there are no available hours. A complete day has 24 available hours. |
| `GET /locator/heatmap/v1/:epoch/:scene/*` | Substitute `{lod}`, `{tx}`, and `{tz}` in a manifest's `tileUrl`. A nonempty tile returns `200`, an empty published tile returns `204`, and an invalid, expired or unpublished key returns `404`. A matching `If-None-Match` returns `304`. |

The manifest fields are `v`, `policyEpoch`, `gridVersion`, `scene`, `mapId`,
`levelId`, `floor`, `cellSize`, `from`, `to`, `publishedThrough`, `detailFrom`,
`tileSize`, `lods`, `blocks`, and `daysUrl`. Each block has
`{ from, to, tileUrl }`. `v` and `gridVersion` are both `1`. `lods` is `[0]`.
A valid preset before the first release has null time fields and an empty
`blocks` array. Append the calendar dates to `daysUrl`.

The public key grammar after `/locator/heatmap/v1/{epoch}/{scene}/` is
`b/{startHour}/{spanHours}/0/{tx}/{tz}.hm` for aligned blocks and
`p/{window}/{publishedThroughHour}/0/{tx}/{tz}.hm` for presets. Key timestamps
are whole hours since the Unix epoch. The watermark is exclusive. Each custom
range resolves to at most 24 disjoint, aligned power-of-two blocks. Sum their
cell values at matching tile coordinates. A preset has one premerged block.

Every value counts released account-presences at a cell in an hour. Bayes
applies the contributor threshold to each hourly cell before computing any
larger block, preset, or daily total. `all` accumulates released hours from
the start of the policy epoch. Manifests and calendar reads use
`Cache-Control: public, max-age=60, s-maxage=300`. Superseded preset snapshots
are addressable for 48 hours from their watermark. Versioned tiles cache for
at most 24 hours, bounded by the remaining retention period. CORS exposes
`ETag` and accepts `If-None-Match`.

## Tile grid and encoding

Use live locator game coordinates. A cell is
`cx = floor(x / 16)`, `cz = floor(z / 16)`. Tiles are 32 by 32 cells.
`tx = floor(cx / 32)` and `tz = floor(cz / 32)`. Use a positive remainder
for each local offset, `((c % 32) + 32) % 32`. In the payload,
`index = lz * 32 + lx`. Counts increase in the order of increasing game X
within a row and increasing game Z between rows.

| Byte offset | Encoding |
| --- | --- |
| 0–3 | ASCII `HM01` |
| 4 | Grid version `1` |
| 5 | Unsigned count width, `4` or `8` bytes |
| 6–7 | Little-endian flags, currently zero |
| 8 onward | Exactly 1,024 little-endian unsigned counts in row-major order |

The decoded body is 4,104 or 8,200 bytes. Use BigInt for 8-byte counts.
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

## Runtime configuration

The primary D1 migration adds account preferences. The dedicated
`HEATMAP_DB` migration adds receipts, hourly counters, release checkpoints,
watermarks, daily totals, and tile objects. The normal deployment script
applies both production migrations. To prepare local databases, run
`pnpm run db:migrate:local` and `pnpm run db:heatmap:migrate:local`.
Local publication and cleanup require `LOCK_SCHEDULED_JOBS=false`.
Before enabling production ingestion, verify that the account contribution switch
is available in Atlos. Phase 1 stores tiles in D1. The optional R2 adapter
requires object expiry and a copy of the existing object set before cutover.

Ingestion and publication each default to disabled. Enabling ingestion needs
`HEATMAP_RECEIPT_SECRET`. `HEATMAP_POLICY_EPOCH` defaults to `v1`.
The per-epoch threshold defaults to five. Keep the epoch and receipt key
fixed during Phase 1. A configured epoch change starts collecting at the next
UTC hour. It leaves a gap until that boundary and serves empty manifests for
the new epoch until publication catches up. Closed hours seal after a
five-minute grace period.
The default receipt lifetime is two hours, raw counters are eligible for
cleanup after 48 hours and publication, and public detailed ranges retain
90 days. The current preset snapshot stays available while its watermark is
current. The publisher retains stored dependencies while catching up.

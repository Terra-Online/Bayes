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
| `GET /locator/heatmap` | Send `scene` and optionally `window=90d\|all`. The default is `90d`. Both windows end at the latest published UTC hour. An unsupported scene or window returns `422 HEATMAP_RANGE_INVALID`. |
| `GET /locator/heatmap/v1/:epoch/:scene/*` | Substitute `{lod}`, `{tx}`, and `{tz}` in the manifest's `tileUrl`. A nonempty tile returns `200`. A published empty tile returns `204`. Invalid, expired, or unpublished tiles return `404`. A matching `If-None-Match` returns `304`. |

The manifest includes the scene and grid metadata, requested `from` and `to`,
`publishedThrough`, `detailFrom`, and up to one entry in `blocks`.
That entry describes a precomputed set of tiles. The first manifest for a
scene has null time fields and an empty `blocks` array until publication.

A tile key ends in `p/{window}/{publishedThroughHour}/0/{tx}/{tz}.hm`.
Each cell counts released account-presences in the selected window. Bayes
applies the contributor threshold to each hourly cell before either rollup.
The 90-day window contains up to 2,160 published hours. The all-time window
starts at the beginning of the policy epoch. Manifests use
`Cache-Control: public, max-age=60, s-maxage=300`. Superseded tile snapshots
are addressable for 48 hours from their watermark. CORS exposes `ETag`
and accepts `If-None-Match`.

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

## Runtime configuration

The primary D1 migration adds account preferences. The dedicated
`HEATMAP_DB` migration adds receipts, hourly counters, release checkpoints,
watermarks, and tile objects. The normal deployment script
applies both production migrations. To prepare local databases, run
`pnpm run db:migrate:local` and `pnpm run db:heatmap:migrate:local`.
Local publication and cleanup require `LOCK_SCHEDULED_JOBS=false`.
Before enabling production ingestion, verify that the account contribution switch
is available in Atlos. Phase 1 stores tiles in D1. The optional R2 adapter
requires object expiry and a copy of the existing object set before cutover.

Ingestion and publication each default to disabled. Enabling ingestion needs
`HEATMAP_RECEIPT_SECRET`. `HEATMAP_POLICY_EPOCH` defaults to `v2`.
The per-epoch threshold defaults to five. Keep the epoch and receipt key
fixed during Phase 1. A configured epoch change starts collecting at the next
UTC hour. It leaves a gap until that boundary and serves empty manifests for
the new epoch until publication catches up. Closed hours seal after a
five-minute grace period.
The default receipt lifetime is two hours, raw counters are eligible for
cleanup after 48 hours and publication, and public detailed ranges retain
90 days. The current preset snapshot stays available while its watermark is
current. The publisher retains stored dependencies while catching up.

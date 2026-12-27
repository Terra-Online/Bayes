# Client integration

Bayes serves the HTTP reference at `/docs` and the generated OpenAPI contract at
`/openapi.json`. The reference defines request fields, response models,
authentication requirements, preconditions, and endpoint-specific recovery.
This guide explains how Atlos and Cor coordinate requests and present results
to users. Use the reference from the backend deployment your client connects to.

`/doc` redirects to `/docs` and follows the same documentation access setting.

The [community footprint heatmap](heatmap.md) covers account preferences,
indefinite storage, public time windows, scene keys and the binary tile format.

## Open the reference

Start the configured local backend with `pnpm dev:local`, then open
`http://127.0.0.1:8787/docs`. The normal local data files and bindings are still
required.

Documentation defaults to enabled when `BETTER_AUTH_URL` names `localhost` or
`127.0.0.1`, and disabled otherwise. Set `API_DOCS_ENABLED=true` or `false` to
override that default. Disabled documentation endpoints return 404. When enabled,
both the reference and specification are readable without a session, including
the descriptions of administrative operations. The operations retain their
normal authentication and role checks.

The local reference allows interactive requests, which execute real operations
against the configured local backend. Outside local development the reference
disables its request controls. This UI setting does not restrict other HTTP
clients. Production documentation remains disabled unless explicitly enabled.
The reference requires access to jsDelivr to load its interactive UI.

To download the running backend's contract and generate TypeScript types for
Atlos or Cor:

```sh
curl --fail http://127.0.0.1:8787/openapi.json -o /tmp/bayes-openapi.json
pnpm exec openapi-typescript /tmp/bayes-openapi.json -o /tmp/bayes-api.d.ts
```

Each client owns its type generation and request implementation. Generated types
describe the wire format; operation and field descriptions explain the guarantees
needed to use it correctly.

Keep exported JSON and generated types as disposable build artifacts. To capture
a particular deployment's contract and cookie scheme, download its `/openapi.json`
when documentation is enabled.

## Browser sessions and account setup

Browser requests use `credentials: "include"`. For deployed frontends, configure
the frontend origin in both CORS and trusted origins. A local Bayes Worker
automatically accepts loopback frontend origins as described in [Local development](development.md).
Browser code cannot set an HttpOnly session cookie
through Swagger's authorization input; use an existing browser session or a
session bearer token for local request testing.

Registration creates the user and default business fields together. Read the
session response after login. If `needsProfileSetup` is true, update that existing
user's profile. Use the session endpoint for the business user profile rather
than treating the login or registration payload as that profile.

The numeric public UID is allocated when the account is created. Its letter suffix
is provisional while `needsProfileSetup` is true; show an unassigned label rather
than presenting that provisional UID as permanent. The first successful nickname
confirmation finalizes the suffix, including when the existing nickname is
confirmed unchanged. A failed save preserves this opportunity. Later nickname
edits keep the complete UID. Read the finalized value from the successful profile
response; do not derive the suffix in the client.

Migration 0040 follows the UGC administration migration 0039 and unifies the user
tables under the authentication ID. Run `scripts/user-migration-preflight.sql`
against the old user schema and resolve its errors first. Quiesce and drain account
and business writes, apply the migrations in order, and deploy the matching Worker
before resuming traffic. Old Worker code cannot run against the unified user schema;
rollback requires restoring the database backup. Existing confirmed UIDs and pending
users' first-confirmation eligibility are preserved.

For a browser sign-in flow:

1. Complete login with browser credentials enabled so the browser accepts the
   session cookie.
2. Read the session with `credentials: "include"` before loading account-specific
   state. If the response requests cookie confirmation, let the browser accept
   the replacement cookie and read the session again. Continue when confirmation
   is no longer requested. If it persists, resolve browser cookie acceptance
   before treating sign-in as complete.
3. Complete profile setup when requested, then load the user's contributions,
   progress, and notification state.

When a protected operation returns 401, re-establish the session before retrying.
A 403 requires resolving the operation's permission or origin requirement;
repeated login alone may not resolve it. An anonymous public read can still
succeed after a session expires, so it does not confirm that the user is signed in.

Social login begins in the browser and establishes a proof cookie before the
provider redirect. After callback processing, the frontend exchanges the returned
short-lived code with the same browser proof and trusted origin. Preserve that
browser context throughout the flow. The code alone is insufficient. Keep session
tokens out of callback URLs.

## Progress synchronization

Register the manifest before reading or syncing its state. Marker manifests keep
the supplied index order after trimming IDs, dropping empty IDs, and removing
duplicates. Compute the SHA-256 hex hash of UTF-8 JSON with this exact property
order and compact serialization:

```js
JSON.stringify({ schemaVersion: 1, mapId: "endfield", points: pointIds })
```

Archive manifests require sorted, unique, trimmed IDs. Their canonical JSON is:

```js
JSON.stringify({ schemaVersion: 1, scope: "intel-archives", archives: archiveIds })
```

For example, when a user marks a point complete:

1. Read state for the registered manifest and keep that state alongside any
   unsent local changes.
2. Prepare a mutation against that state's revision with a new mutation ID.
   Keep the complete request until its outcome is known.
3. If the response is lost, resend that same request. Do not change its timestamp,
   revision, or selected IDs while keeping its mutation ID.
4. If the request conflicts with a newer revision, reconcile the user's intended
   changes with the current state supplied by the conflict response, then submit
   a new mutation. Preserve other devices' changes unless the user chooses to
   override them. Re-read state if a complete current view is still needed.
5. Keep the acknowledged revision for subsequent writes. A metadata-only
   acknowledgement does not replace the complete local selected-ID set. A replay
   acknowledges the earlier mutation; another device may have written since then.

If a patch would clear the last visible map marker, the server returns HTTP 409
with `PROGRESS_CLEAR_CONFIRMATION_REQUIRED` and `details.current`. When one
side is empty, offer the nonempty copy or dismiss the dialog without writing.
Do not send `confirmClearAll` from conflict resolution or background retries.

Apply migration 0047 before deploying the history endpoints. Authenticated
`GET /progress/v1/history` lists the last 50 committed marker versions in
descending order. A pre-upgrade account starts with its current snapshot.
The same 50-version window applies to preview and restore. An older target
returns `404 SNAPSHOT_NOT_FOUND`. Bayes retains committed versions for the
lifetime of the account. Earlier pruning cannot be undone by this change.
Request `?version=N` for the complete point IDs and the count still visible
on the current index. Compare sets of IDs across versions. A zero visible
count makes a snapshot read-only.

After previewing the change and receiving confirmation, send
`POST /progress/v1/restore` with the listed head's `baseVersion`,
`baseRevision`, `markerIndexHash`, the earlier `targetVersion`, a new
`clientMutationId` and `updatedAt`. Refresh on a missing target or stale
head. A successful change creates a new version and leaves archives alone.

Keep retained marker IDs when reconciling manifest changes. Respect the
server's cache headers for aggregate statistics; viewer-specific responses must
remain private.

## Public content and contributions

Use the following JSON reads once the target backend serves `/ugc/v1`.
The previous GET routes remain available with the same parameters, identity
rules, response models and cache policy during the [transition](operations.md#ugc-query-migration).
Existing OpenAPI operation IDs still refer to the old paths. New generated
methods start with `ugc`.

| Query | Preferred GET | Deprecated GET |
| --- | --- | --- |
| Image list | `/ugc/v1/images` | `/uploads/v1/images` |
| Own images | `/ugc/v1/images/mine` | `/uploads/v1/images/mine` |
| Image context | `/ugc/v1/images/{id}` | `/uploads/v1/images/{id}` |
| Comment trees | `/ugc/v1/comments` | `/uploads/v1/comments` |
| Own comments | `/ugc/v1/comments/mine` | `/uploads/v1/comments/mine` |
| Comment context | `/ugc/v1/comments/{id}` | `/uploads/v1/comments/{id}` |

Keep writes, translations, image files and comment attachments on
`/uploads/v1`. Follow the returned file URLs. Do not retry an error on the
other prefix. A 404 may mean that the author removed the content.

For a point's content screen, keep independently loaded sections if the UI
needs to show each result as soon as it arrives. A failed or incomplete read must not clear
previously loaded content as though the point had no contributions. Use the
reference's partial-result fields and section errors to identify what to retry.

For the detail gallery, request `GET /ugc/v1/images` with one `markerId`
and `view=detail` to read current visibility. Signed-in clients can add
`includeMine=1` for their pending images. Exclude stale owner entries from the
gallery. UserHub can still preview those images through the contribution archive.

Image lists and detail sections default to the 10 most recent images per marker
and section. Set `limit` on image lists or `imageLimit` on combined detail reads
to request 1–24 images. Hover previews choose the most upvoted of the latest
10 public images, preferring the oldest for ties. To open a particular public
image even when it falls outside that page, include `imageId` in the point link.

Atlos requests up to 24 image records for an open detail gallery. It displays
the latest 10 public images and finishes any series crossing that boundary.
Consecutive images by the same public UID with gaps of at most 15 minutes
play in upload order. The gallery keeps pending images first and reserves
space for a linked image within the 24-image cap.

When both sections are needed together, `GET /ugc/v1/detail?markerId=abc&scope=prod`
returns `images` and `comments`. Add `includeMine=1` for the active user's
`mine` image section. The entire response is private. On 207 keep every
successful section and retry only the failed reads. On 401 or 403 recover
public content without the owner option or credentials. On 503 preserve
previous content and respect Retry-After. Discard results if the session
changes while loading.

For map hovers, `GET /ugc/v1/previews?markerIds=abc,def&scope=prod` returns
one selection per successfully read marker. Send no credentials. Both
`imageId` and `url` are null for empty markers. A failed marker appears
only in `failedMarkerIds`, even on 200. Keep these summaries separate from
full gallery data and honor the response cache policy.

When `POST /uploads/v1/images` returns `reused: true`, the submission belongs
to an earlier upload by this author at this point in the same environment.
Use its returned status and ID. A published image needs no further review.
Matching uses the stored image bytes after processing. Changing the caption or
filename does not update an existing submission or create a new one.

After submitting new content, show that it is awaiting moderation and track it in
the author's contributions. Submission acceptance and visibility to the author
do not establish publication. Keep the public view separate from the author's
view when showing moderation state.

Before editing a comment, load its current context and preserve the approved
snapshot on which the edit is based. If the comment changes before the edit is
accepted, refresh it and let the user reconcile their draft. Do not silently
overwrite a newer version. Reports survive edits and moderation decisions.
Author deletion removes public availability while retaining content and versions.

Comment trees include hidden connector nodes with `type: "placeholder"`. These
nodes carry structure only; show no body, author, reaction, translation, edit, or
reply controls for them. Keep connectors when rendering public descendants.
Honor context truncation when offering navigation to the rest of a discussion.

When creating or editing a comment or reply, send a UUID as `clientRequestId` in JSON or
as a multipart field with screenshots. Send at most ten repeated `file` fields,
15 MiB each and 24 MiB combined including retained files. The `attachments`
field is an ordered JSON array of `{fileIndex, spoiler}` for new files (zero-based)
and `{id, spoiler}` for files from the approved baseline. Omit it on text-only
edits to preserve all files, or send an empty array to remove them.
Read files from `/uploads/v1/comments/{id}/snapshots/{snapshotId}/attachments/{attachmentId}`.
Only the uploader can change this list. Spoiler flags control presentation.
 Keep the UUID while retrying the same
draft. Generate a fresh UUID when the user changes the draft or starts another
comment. Bayes scopes the UUID to the uploader and returns the original
acceptance receipt on replay, including after review. Load the comment context
for its current state. Older clients can omit the field and should reconcile
the author's submissions after an uncertain response before posting again.

For screenshot uploads and replacements, include the signed-in user's public
UID in the multipart field `expectedPublicUid`. If the cookie has changed to
another account, Bayes returns `409 COMMENT_ACCOUNT_CHANGED` before storing
the attachment. Clear the previous account's draft and refresh the session.

Do not apply one automatic retry rule to all writes. Progress mutations have
explicit retry identity, while repeated comment votes can toggle the result.
After an uncertain outcome, reconcile the relevant state before repeating a
write whose operation does not promise safe replay.

## UGC administration

Review every entry in the snapshot's `attachments` list before approval.
Reviewers and administrators can open each pending image at
`GET /moderation/v1/pending/{id}/snapshots/{snapshotId}/attachments/{attachmentId}`.
The administrator-only historical file route accepts `?attachmentId=...`.

Apply migration 0050 before deploying. Keep `COMMENT_ATTACHMENTS_ENABLED` off
until anonymous reads of both `comment/` and `_test/comment/` are blocked on every bucket domain and existing cached copies purged.
Verify with a known test object via both direct and authenticated reads.
Then set the binding to `true` and enable the client. Roll back by disabling
uploads, leaving the additive columns intact for retained versions.

Administrator reads expose the current frontier, public snapshot, deletion facts,
`lifecycleVersion` and each snapshot's `reviewVersion`. Capture these values with
what the administrator inspected. Delete binds the frontier and lifecycle version;
restore binds the lifecycle version; review correction binds the selected snapshot's
review status and review version. A `409 MODERATION_CONFLICT` requires refreshing
and a new explicit action. Versions detect changes away and back. No-op operations
add no audit entries.

A content correction appends a snapshot from new text or a retained source snapshot
of the same submission. It does not change revision order or overwrite history.
A pending frontier prevents another append. Deleted content can be corrected but
is not queued until restored. Queue delivery failure leaves the committed revision
recoverable through backfill. Delivery bookkeeping errors after a successful send
are logged without failing the saved edit request.

Canonical deletion fields are `deletedAt`, `deletedBy` and `lifecycleVersion`.
Existing `authorDeletedAt`, `adminDeletedAt` and `adminDeletedBy` read aliases are
derived from the current deleting actor; they are not independent restrictions.
Owner DELETE retains its `authorDeletedAt` acknowledgement and adds `deletedAt`
and `deletedBy`. Only administrators restore deletions, independently of review. Cor sends
`expectedLifecycleVersion` with disable actions. An older unversioned disable is
accepted for initial deletion or an eligible already-deleted no-op, but conflicts
after restoration.

Editorial revisions and review corrections do not award points or notifications;
delete and restore do not alter points. Ordinary first-time moderation retains its
scoring. Periodic image-quality evaluation uses preserved normal-review scoring
facts rather than corrected review visibility.

Submission, snapshot and report histories are retained. Report clears record one
event per affected report under a shared `operationId`; current `flagCount` counts
active reports. History pages use opaque cursors, and snapshot pages use revision
boundaries. Migration 0039 starts new lifecycle and report histories without
backfilling older actions; missing history does not mean an action never happened.
Historical images and administrative history remain private to administrators.
Migration 0039 and the matching backend must roll out together with UGC writes
quiesced; the old backend references deletion columns removed by the migration.
Applying application code alone does not migrate the database.

## Live notification protocol

Connect to the notification WebSocket using the authenticated browser session.
Use a stable `clientId` for one logical connection; a new connection with the same
ID replaces the previous one for that account.

The server sends JSON frames with an `event` discriminator:

- `notification.ready`: contains `unread`, the current unread-count snapshot.
- `notification.upserted`: contains `notification` and `unread`. Upsert the
  notification by ID and replace the unread counts with the supplied snapshot.
  Notification fields use the HTTP notification model from the OpenAPI reference.
- `notification.read`: contains `category`, `ids` (an array, or `null` for the
  whole category), `readAt`, and `unread`. Mark matching items read only when their
  event timestamp (`createdAt`) and inbox arrival time (`projectedAt`, falling
  back to `createdAt` for old responses) are both at or before `readAt`. Later
  projections of older events stay unread. Replace the unread counts with the
  supplied snapshot. Apply the event even when the inbox panel is closed;
  receiving it does not require another HTTP request.

Successful single, batch and category-wide read changes publish this event after
persistence. Batch IDs are trimmed and deduplicated; blank IDs are ignored. Writes
that change no rows do not broadcast. The server attempts delivery to at most the
account's 10 newest connections per event. Tabs count separately, and the initiating
connection counts if selected. Other connections remain open. The cap applies to
read updates, not new notifications, incoming request rate or queue length.

Delivery runs through Workers `waitUntil()`: HTTP waits for persistence and response
counts, but not WebSocket delivery. Background delivery and the HTTP response can
arrive in either order. While loading an inbox page, preserve live changes and
apply them over the response; an older HTTP response must not restore unread items
or overwrite newer live counts. Ignore callbacks from a previous login session.

Read delivery is best effort; a send failure does not undo the saved read. Reconnect
restores counts with `notification.ready`; reopening the inbox reloads items. There
is no durable retry queue or application retry loop. Platform automatic retries
cover eligible DO transport failures, not execution errors, overload, HTTP error
responses or individual WebSocket sends. They do not guarantee browser receipt.
See [Cloudflare automatic retries](https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/).

Heartbeats are text frames, not JSON. Send an eight-character alphanumeric nonce;
the server echoes it unchanged. `OEMping1` is also an automatic echo heartbeat.
After a missed acknowledgement, use a fresh nonce so a delayed echo cannot
acknowledge a later probe. The text frame `close` requests a normal close.

On disconnect, reconnect with backoff. The ready frame restores badge counts;
refresh the HTTP inbox to reconcile messages missed while disconnected. Live
delivery is an update signal, not a durable replay stream.

## Live position protocol

Keep the public UID from the session that started the binding flow. Send it as
`expectedUid` in the JSON bodies for `exchange-token` or `exchange-code` and
then `bind-role` under `/binding/v1/endfield/`. Use the same value in the
`x-oem-expected-uid` header on `GET /binding/v1/endfield/status` and
`GET /locator/position`, including when requesting a socket ticket.
These checks are optional for older clients. If Bayes returns
`409 ENDFIELD_BINDING_ACCOUNT_MISMATCH`, discard the pending flow and reload
the session before continuing. Binding versions alone cannot detect every
account switch.

Complete official account binding and policy agreement before connecting.
Obtain a short-lived socket ticket from the position HTTP endpoint when the
WebSocket client cannot supply session credentials. Keep tickets out of
application logs.

Position frames are JSON with a `type` discriminator:

- `status`: `status` is `connecting`, `connected`, or `reconnecting`, with an
  optional human-readable `reason`.
- `position`: `data` follows the position model in the HTTP reference. `binding`
  is included only when requested through the connection query.
- `error`: `error` contains `status`, `code`, `message`, optional `details`, and
  possibly `requestId`. The frame also carries the request ID when available.

The backend can reconnect its upstream while keeping the client connection open.
Treat `reconnecting` as a transient state. Authentication and access checks may
fail after the HTTP upgrade, so handle error frames as well as handshake errors.
If the client connection closes, reconnect with backoff and obtain a fresh ticket
when the previous one expires. Sending the text frame `close` stops the stream.

## Notification inbox collection

Opening the notification center should call authenticated `POST /notify/v1/sync`
before refreshing the list and unread counts. Ordinary list/count/read requests
use the inbox only. A post-commit hint or sync collects at most 200 user-related
events per source per run; repeat sync to drain a larger recent backlog. Events
older than 14 days are permanently skipped if not yet collected; existing inbox
entries remain. Missed hints require a later trigger within this window.

Notifications have independent IDs and first-read timestamps, with `isMultiMsg:
false` and `messages: []`. Clients may group display items and mark their underlying
IDs read together; unread counts count individual entries. Historical cards are
split once with inherited read state, so unread totals can increase. Discard old
pagination cursors after cutover and refresh from the first page. Read-all applies
to entries present at execution; later projections remain unread even when their
event timestamps precede the read-all request. Atlos integration is separate.

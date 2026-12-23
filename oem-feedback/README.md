# OEM feedback

Atlos submits to `POST /feedback/v1` on the OEM API. Bayes validates the input,
rate limits requests, and reads the OEM public UID and nickname from a valid
session. Missing, expired, or invalid sessions submit as a guest. It passes the
Markdown, optional author, and images through
the `OEM_FEEDBACK` service binding. Send JSON for text-only submissions or
multipart form data with one `file` field per image. Each image follows the UGC
MIME and byte limits, capped at Discord's default 20 MiB attachment limit. A
suggestion allows up to 10 images and 24 MiB of image data in total.
The delivery Worker has no public route.

The Worker uses the same Discord bot identity as Dovetail (`柔軟山`) and opens
one post per suggestion in the `#suggestions` forum. Bayes reserves a sequential
D1 ticket before forwarding the post. The title uses `[OEM Suggestion] OEMFB-A001`
and the response exposes the same ticket number. The submission UUID remains
the internal retry key. The ticket number survives failed delivery attempts and
can identify the suggestion in other systems. The starter message contains the
original Markdown and displays `<nickname> | OEM ID <public UID>` or a guest
label. Attachments are forwarded
byte-for-byte in the same request. Mentions are disabled.

Each delivery receipt stores a fingerprint and, when confirmed, the Discord
thread ID. Numbered, confirmed receipts are retained to prevent duplicate posts
after the retry window. Unconfirmed receipts expire after 24 hours. The
fingerprint includes the ordered attachments when present. A definitive Discord
rejection allows a retry. An ambiguous result keeps the receipt so resubmitting
the same ID cannot create another post during that window.

## World startup errors

Only the two World origins can submit the JSON issue variant to the same
endpoint. The report includes the error and a bounded set of diagnostics. It
does not accept images or resolve an account. Apply D1 migration
`0045_world_issue_tickets.sql` and `0046_ticket_delivery.sql` before deploying Bayes.

## Recovery and retention

Bayes stages files under random `attachments/` prefixes in private APAC bucket
`opendfieldmap-tickets` (binding `TICKETS`). A 30-day lifecycle rule sweeps
interrupted uploads. D1 reserves the number and saves the body, diagnostics or
author, and ordered manifest in one transaction in `feedback_tickets` (A) or
`world_issue_tickets` (B). Historical rows without payload cannot be replayed.

HTTP 200 confirms a receipt, 202 means saved for retry, 409 means uncertain.
The minute scheduler retries definite failures with exponential backoff up to
ten attempts. Worker error logs flag failures 1, 3 and 6, interruptions and
review cases. Monitor `feedback delivery alert`. The scheduler removes private
copies at 23 hours after confirmation or 30 days minus one hour after receipt,
whichever comes first. Discord posts, fingerprints and ticket metadata remain.

Inspect id, delivery, attempts, last_error, due_at, purge_at and thread_id only.
Times are Unix milliseconds. Check active and archived threads by ticket first.
For uncertain delivery wait out the relay's 24-hour guard and check again.
If found, reconcile the verified thread_id, set delivery to sent, clear due_at
and shorten purge_at to at most 23 hours from now. Only for a confirmed absence,
bind the numeric ticket ID in this guarded statement (example for A).

```sql
UPDATE feedback_tickets SET delivery='pending', due_at=0, attempts=0
WHERE id=?1 AND delivery IN ('review','pending') AND thread_id IS NULL
AND payload IS NOT NULL AND purge_at>unixepoch()*1000 RETURNING id;
```

The next cron uses the original UUID and files. Verify the Discord post and receipt.

## Issue destination

The private Worker checks the configured `DISCORD_ISSUE_CHANNEL_ID` and guild
before sending. A forum receives a thread named `[OEM Issue]OEMIS-B001` and
a text channel receives the same label above the diagnostic embed. The bot
needs access to view the channel, send messages and embed links. A failed
check leaves the issue unsent. Retrying uses the original UUID and ticket.

## Discord replies

Dovetail listens for replies by members who can manage messages in a
suggestion thread opened by the bot. It signs the JSON request to
`POST /feedback/v1/discord-replies` with HMAC-SHA256 and retains pending
deliveries in its local bridge database. Bayes looks up the original OEM
recipient in D1 and deduplicates the notification by Discord message ID. Replies
appear in Interactions with the Discord author's name, text, and a link to the
reply. An attachment-only reply appears with its Discord link.

D1 migration `0042_feedback_tickets.sql` adds the ticket table and imports
previously registered threads. Publish Bayes with the migrations before enabling
the relay, and publish an Atlos build that
recognizes `community.feedback.reply` before Dovetail starts delivering that type.
Configure `OEM_FEEDBACK_BRIDGE_SECRET` as a separate shared secret of at least 32
characters on Bayes and Dovetail. Set Dovetail's `DOVETAIL_FEEDBACK_URL` to the
full HTTPS callback URL. The Bot token stays on the Discord-facing services.

New signed-in submissions are registered when Discord confirms their posts.
Guest submissions and posts created before the routing table have no recipient.

## Release

Deploy the feedback Worker in the same Cloudflare account as Bayes before
deploying Bayes. Configure the Dovetail bot token as the feedback Worker secret
`DISCORD_BOT_TOKEN`. The token can be supplied to the Wrangler secret prompt.

```sh
pnpm run feedback:deploy
pnpm exec wrangler secret put DISCORD_BOT_TOKEN --config oem-feedback/wrangler.toml
WAF_SYNC=1 pnpm run deploy
```

Publish Atlos after the Bayes endpoint is available on both API domains. For
local development, run `pnpm run feedback:dev` alongside Bayes. Wrangler connects
the two local Workers through the service binding. A local Worker with a valid
bot token posts to the configured Discord forum.

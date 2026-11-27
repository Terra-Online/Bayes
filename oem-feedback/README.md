# OEM feedback

Atlos submits to `POST /feedback/v1` on the OEM API. Bayes validates the input,
rate limits requests, and reads the OEM public UID and nickname from the current
session when present. It passes the Markdown and optional author through the
`OEM_FEEDBACK` service binding. The delivery Worker has no public route.

The Worker uses the same Discord bot identity as Dovetail (`柔軟山`) and opens
one post per suggestion in the `#suggestions` forum. The title is derived from
the first line. The starter message contains the original Markdown and displays
the OEM public UID and nickname or a guest label. Mentions are disabled.

Submission receipts expire after 24 hours. Each receipt stores a fingerprint and,
when confirmed, the Discord thread ID. A definitive Discord rejection allows a
retry. An ambiguous result keeps the receipt so resubmitting the same ID cannot
create another post during that window.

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

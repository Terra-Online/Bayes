# Backend usage metrics

Administrators can read `GET /admin/v1/reports/service-usage`. The response is
private and contains only aggregate counts. `daily` spans the latest 90 UTC
dates, `totals` covers all stored dates and `sync` separates each cloud service's
baseline from its new, transactional counter. Times are Unix milliseconds
except for ISO `generatedAt` and UTC calendar dates.

| Origin | Source | Meaning |
| --- | --- | --- |
| retained | Receipts present at migration | Partial daily history, subject to earlier cleanup and account deletion |
| commit | A newly committed map or archive receipt | Exactly one changed or unchanged acceptance per inserted receipt, including a map restore |
| request | Selected backend responses | Observed ok, replayed, conflict, rejected or failed requests |
| stream | Admitted location socket | First position sent once per downstream connection, or a connected stream that closed without a position |

Use `acceptedSinceCutover` for exact accepted cloud operations since
`capturedAt`. It sums changed and unchanged commits. Idempotent replay of an
existing receipt, rejected requests, rollbacks and outbox retries do not
increment it. An operation accepted again after its idempotency record expires
counts as another acceptance. The unit is a server mutation, not a click.

`knownAccepted` adds the sum of stored versions at migration and the retained
unchanged receipts. Changed receipts already contributed to those versions.
Historic deletions, older no-ops and any prior data resets cannot be recovered.
Treat this as historical evidence, never as an exact lifetime request count.
The two cloud services have independent sequences. Never add request or stream
counts to receipt totals. A successful restore is also a map change.

Request observations cover map and archive reads, history, restores, replay
and error outcomes, official map reads, single position requests, role binding,
switch, refresh, disable and unlink. Preflight, 401 and 429 responses are
excluded. Official reads do not imply a user applied the returned marks.
One stream can include several upstream reconnects. A new client connection
counts separately. These observations run in the background and can be lost
if interrupted. They never store user identifiers, URLs, request bodies,
location coordinates or individual frames. Failed writes log only the fixed
metric keys. Transactional receipt counts survive deletion and receipt pruning.

```sql
SELECT service, origin, outcome, sum(count) AS total
FROM service_usage_daily
GROUP BY service, origin, outcome
ORDER BY service, origin, outcome;
```

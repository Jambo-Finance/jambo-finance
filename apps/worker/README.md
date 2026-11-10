# Application mail worker

Node24 standalone compiled TypeScript consumes `@jambo-finance/mail`, `pg` and
pg-boss12.38.1. One supervised process uses concurrency1, a two-connection pg-boss
pool and a separate two-connection bounded business-read/receipt pool. No Next
module is imported. No web request launches this worker.

Configuration is private process environment: existing `DATABASE_URL` and SES
settings, independent base64 `MAIL_DELIVERY_KEY`, canonical `PUBLIC_APP_ORIGIN`,
and an **explicit** `MAIL_POLL_SECONDS` integer1–300. All local, configured ngrok
and main-site web instances sharing the development queue use that same
`PUBLIC_APP_ORIGIN` for outbound links, matching this worker. Their per-instance
`BETTER_AUTH_URL` continues to own request transport, cookies and origin checks;
it does not select outbound links. A mismatching saved mail origin is skipped.
There is no silently selected
latency/cost setting. LISTEN/NOTIFY is disabled. Polling/queue maintenance can keep
Neon active, so delayed pickup and active-compute cost must be accepted together.
Source is not a provider configuration or permission to run against a retained DB.

Before activation, the deployment/migrator owner must separately install the
reviewed queue schema/version, standard `application-mail` queue, delivery/guest
tables and narrow roles against the explicit target. Worker startup
uses `migrate:false`/`createSchema:false`; it does not create tables or grants.
Exactly one replica is required for the initial1submission/second process-local
pace. The source does not establish aggregate quotas across replicas or unrelated
Auth senders. Current sandbox recipient/quota restrictions remain real gates.

Processing commits a short delivery-row claim/token/60second lease, performs
bounded current source/contact/proof reads, renders, rechecks and invokes SES
with SDK retries disabled and a10second abort deadline. No Auth/ticket/proof lock
or database transaction spans SES I/O. Receipt/failure writes require the same
attempt token, so a stale worker cannot replace a newer outcome. The network call
cannot be atomic with revocation; a code sent just before expiry/revocation still
must pass the independent live proof checks and grants no account authority.

Queue expiry120seconds, six total automatic attempts, exponential retry30seconds
capped900seconds and bounded row leases provide recovery. SIGTERM/SIGINT stops
fetching and asks pg-boss to drain; a killed process recovers through queue/row
expiry. A successful saved acceptance makes a lost queue acknowledgement harmless.
Acceptance without a saved receipt is **ambiguous** and may duplicate on retry.
No claim of inbox delivery or exactly-once email is made.

Logs contain event/category/deliveryID only, without addresses, ticket IDs/text,
codes/ciphertext, credentials, provider errors or SQL parameters. `review inspect`
lists at most100 failed or ambiguous records and failed-job correlations. It is
an operator command, not a web dashboard or background replay. `review replay
<delivery-uuid> <expected-revision> <review-uuid> --acknowledge-duplicate-risk`
only atomically requeues failed or expired ambiguous notices after explicit review;
the queue must contain a settled failed job and no live/queued attempt. Codes use resend.
Use the reviewed operator role and confirm target independently before execution.
No runtime worker grant implies replay permission.

## Recorded local verification

Root ran the checks serially. The [12 worker pure tests](../../docs/output/general-support-foundation-2026-11-08/g1c-worker-pure.log)
and [five mail tests](../../docs/output/general-support-foundation-2026-11-08/g1c-mail-pure.log)
pass. Actual disposable PostgreSQL coverage passes 17 delivery entries, 24
guest/schema/native integration entries, one supervised-worker entry and six
saved-migration entries: 48 including parent tests, plus the earlier
[seven compatibility checks](../../docs/output/general-support-foundation-2026-11-08/g1c-queue-compatibility.json).

The [delivery log](../../docs/output/general-support-foundation-2026-11-08/g1c-delivery.log)
records transactional intent/job rollback, actual pg-boss fetch/complete, pending
NULL-expiry proof, retry bounds, concurrent claims/stale tokens, consumed/expired
ciphertext purge, reviewed replay, metadata privacy and the documented duplicate
window. The [guest/native log](../../docs/output/general-support-foundation-2026-11-08/g1c-guest-pg.log)
includes current verified recipient checks and restricted role boundaries. The
[worker lifecycle test](../../docs/output/general-support-foundation-2026-11-08/g1c-worker-pg.log)
processes real queued work under the candidate restricted role with fake SES.
The [saved-migration rehearsal](../../docs/output/general-support-foundation-2026-11-08/g1c-mail-migration.log)
preserves populated history and the unmodified active journal; it does not
register/apply candidates to a retained target. [Cleanup evidence](../../docs/output/general-support-foundation-2026-11-08/g1c-database-cleanup.json)
records all owned PostgreSQL fixtures closed and the exact baseline IPC IDs retained.

The [isolated build](../../docs/output/general-support-foundation-2026-11-08/g1c-build.json)
passes normal Next 16.4.5 Turbopack web output and compiled mail/worker packages
without private environment input. The final outbound-origin regression passes
with actual local/ngrok cookies and a common-origin fake worker. Guest browser
checks pass48 contexts,5 flows and2 sign-in entry checks; actual HTML email
composition passes18 contexts with inspected screenshots. The final G1c receipt
records exact scope and limitations.
These checks changed no real environment or grants, contacted no mail provider,
sent no actual mail and performed no VPS operation or deployment. Live
credential/inbox/feedback acceptance, native-language,
screen-reader and physical-device review remain separate. Wakeup cadence/cost,
single-worker supervision, actual sandbox recipients/quotas and a tested monitored
feedback/suppression process remain activation gates.

The current native integration log is `g1c-origin-pg.log` (eight entries), replacing
the seven native entries inside the earlier combined23-entry guest log. Counts
above do not add repeated runs. The final build log records pnpm's automatic
pinned-dependency verification/restoration inside its isolated copy; shared
installed dependencies and outputs were untouched.

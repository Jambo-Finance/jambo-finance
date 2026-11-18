# Application mail worker

The standalone TypeScript worker uses Node 24, `@jambo-finance/mail`, `pg` and
pg-boss 12.38.1. One supervised process waits on a private Unix socket. Startup,
acknowledged mail work, and known retry or expiry deadlines start a drain.
During a drain, pg-boss and the delivery repository each use a pool capped at two
connections. The worker stops pg-boss and closes both pools before reporting
idle. The socket stays available, and reading its status performs zero SQL.

Configure `DATABASE_URL`, the ZeptoMail settings below, the independent base64
`MAIL_DELIVERY_KEY`, canonical `PUBLIC_APP_ORIGIN`, and these private process
settings before running `pnpm --filter @jambo-finance/worker start`:

| Setting | Accepted values and use |
| --- | --- |
| `MAIL_WAKE_SOCKET_PATH` | Absolute normalized Unix socket path, at most 100 bytes. The containing directory belongs to the worker and has mode 0700. The socket has mode 0600. Share the worker UID and socket directory with the deployed web process. |
| `MAIL_POLL_SECONDS` | Explicit integer 1–300. Used for a due row that cannot yet be claimed, and as the basis for failure backoff. An empty queue schedules no poll. |
| `MAIL_WORKER_CONCURRENCY` | Integer 1–32, default 1. Limits concurrent queue jobs in the one process. |
| `MAIL_SEND_STARTS_PER_SECOND` | Integer 1–100, default 1. Spaces all ZeptoMail submission starts across jobs and drains. |

The web sender and worker use the same ZeptoMail configuration contract.

| Setting | Accepted values and use |
| --- | --- |
| `ZEPTOMAIL_API_URL` | The documented HTTPS send URL for the selected Agent, such as `https://cpaas.zoho.com/v1.1/email`. |
| `ZEPTOMAIL_SEND_TOKEN` | The raw Agent send token, supplied privately at runtime. The adapter adds the authorization prefix. |
| `ZEPTOMAIL_FROM_ADDRESS` | One sender address authorized for the selected Agent. Carry forward the current From address. |
| `ZEPTOMAIL_REPLY_TO_ADDRESS` | Optional default human reply mailbox in Lark. Without a default or a message-specific override, the sender omits Reply-To. |

The accepted `7bed92c` release uses protected ZeptoMail settings for web and
worker. General Support receipt, staff reply and resolution notices route
human replies to the Lark `support@jambofinance.com` mailbox and retain the
configured From. Case notices use the configured Lark Reply-To when set.
Signed-out proof codes omit Reply-To. The deployment helper uses the transport
and settings saved with each release during recovery.
[Release settings and recovery](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md).

The owner reported one General Support receipt and its reply reaching Lark.
Its raw headers and matching Agent event remain open. Live Auth and Case inbox
evidence, the Case reply to Lark, and founder-owned feedback and suppression
remain separate checks. [Owner acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance).

All configured local, ngrok and deployed producers use the same outbound
`PUBLIC_APP_ORIGIN`. The deployed producer and operator replay use the private
socket. Remote producers use the dedicated 32-byte canonical base64
`MAIL_WAKE_RELAY_SECRET` and a signed empty POST to the configured origin's
`/api/mail-worker/wake` endpoint. The deployed relay uses its local socket.
The shared transaction advisory lock covers producer commit or rollback. An
acknowledged wake survives a web process crash because the separate worker waits
for the transaction before scanning the queue. A worker restart also reconciles
the queue through the same lock. A failed wake acknowledgement rolls back the
configured producer's mail transaction.

Before activation, the deployment/migrator owner must separately install the
reviewed queue schema/version, standard `application-mail` queue, delivery/guest
tables and narrow roles against the explicit target. Worker startup
uses `migrate:false`/`createSchema:false`; it does not create tables or grants.
Run one sender replica and set the rate within the verified Agent limits after
allowing capacity for Auth mail. The worker reads tuning at startup. To apply
new values, use the owner-controlled worker runtime environment and a supervised
restart. The private status snapshot exposes effective values, phase, the last
observed queue size and age, and the last recorded outcome. Staff Workspace
allows both current Admins to read this snapshot. Keep the dated queue
observation separate from current process liveness.

### Case Staff notice delivery

The November 18 Case extension reuses the existing Staff queue and delivery
processor. Portable `staff_notice_delivery.notice_scope` selects either the
existing General Support authority or independent `tax-filing-case` authority.
Existing General Support and device-test rows default to `general-support` and
keep their IDs. New Case deliveries use a separate deterministic namespace and
email only; no Case Push dispatch is included.

Before any revised shared queue producer or worker release, register and rehearse
the additive scope column/check, Case notice table and restricted column grants,
even with Case producers off. Shared claims and enqueue statements require the
scope column. Keep registered `0017` immutable; the portable scope draft supplies
only the reviewed ALTER extension for an existing table. Activation remains off.
The [Case guide](../../apps/web/src/features/tax-filing-cases/README.md#staff-assignment-and-client-reply-alerts)
owns producers, in-app reads, tests and activation steps.

Case dispatch checks the exact unrevoked conversation grant, current Case staff
eligibility, exact Workspace membership generation, retained source audit and
verified unchanged recipient address. It rechecks after rendering immediately
before submission. Regrant/reactivation cannot revive an old alert. Emails use
generic wording and a protected conversation link without client identity or
message text. English is the fallback until staff email-language preferences
exist. Uncertain submissions and expired in-flight attempts remain held without
automatic resend. Existing finite drain, pacing and lease behavior are unchanged.

Processing commits a short delivery-row claim/token/60second lease, performs
bounded current source/contact/proof reads, renders, rechecks and invokes
ZeptoMail over HTTPS with a 10-second abort deadline. The adapter makes one
fetch call and the queue owns retries. No Auth, ticket, or proof lock or database
transaction spans the provider request. Receipt and failure writes require the same
attempt token, so a stale worker cannot replace a newer outcome. The network call
cannot be atomic with revocation; a code sent just before expiry/revocation still
must pass the independent live proof checks and grants no account authority.

Queue expiry of 120 seconds, six total automatic attempts, exponential retry
starting at 30 seconds and capped at 900 seconds, and bounded row leases provide
recovery. SIGTERM/SIGINT stops wake admission and fetching, aborts current attempts
and closes the socket and pools. A killed worker recovers through queue and row
expiry. A saved acceptance makes a lost queue acknowledgement harmless.
An uncertain provider response or failed receipt write holds the attempt for
review. Recovery also holds expired sending leases and
older pending transport failures. Automatic retries continue for failures known
to occur before submission.
New receipts use `zeptomail:<request_id>`. The opaque delivery UUID is the
`client_reference` for Agent log lookup. It gives operators a correlation value
and carries no provider deduplication guarantee.
No claim of inbox delivery or exactly-once email is made.

Logs contain event/category/deliveryID only, without addresses, ticket IDs/text,
codes/ciphertext, credentials, provider errors or SQL parameters. `review inspect`
lists up to 100 failed or ambiguous records and their queue correlations. It is
an operator command, not a web dashboard or background replay. `review replay
<delivery-uuid> <expected-revision> <review-uuid> --acknowledge-duplicate-risk`
atomically requeues failed or expired ambiguous notices after explicit review.
The queue must retain a failed job or a completed job with the review marker.
Replay requires no live or queued attempt. Codes use resend.
Use the reviewed operator role and confirm target independently before execution.
No runtime worker grant implies replay permission.

## Recorded local verification

For the current offline transport and worker checks, build Mail before the worker
in a dedicated check checkout and use synthetic data and a fake HTTP response.

```sh
pnpm --filter @jambo-finance/mail build
pnpm --filter @jambo-finance/mail test
pnpm --filter @jambo-finance/worker build
pnpm --filter @jambo-finance/worker test
pnpm test authentication-client web-email-sender
```

The checks verify the request, Reply-To, acceptance and current eligibility,
failure, retry and cancellation behavior. The dated receipts below describe the
earlier SES release rehearsal.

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
credential, inbox and feedback acceptance, native-language review, screen-reader
checks and physical-device review were outside that rehearsal. Use the current
owner acceptance receipt above for the ZeptoMail checks.

The current native integration log is `g1c-origin-pg.log` (eight entries), replacing
the seven native entries inside the earlier combined23-entry guest log. Counts
above do not add repeated runs. The final build log records pnpm's automatic
pinned-dependency verification/restoration inside its isolated copy; shared
installed dependencies and outputs were untouched.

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
configured From. The local Case routing candidate overrides Reply-To with
`taxfilings@jambofinance.com`; releasing it remains a separate step.
Signed-out proof codes omit Reply-To. The deployment helper uses the transport
and settings saved with each release during recovery.
[Release settings and recovery](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md).

The [owner acceptance record](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance)
separates inbox/reply evidence from saved worker acceptance. Keep the original
`CASE-0513699-K7M4` send held. Shared notices and live Case import stay off.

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

### Staff Workspace notice delivery

Keep live activation owner-controlled. The General Support shared-mailbox
creation notice uses `application-mail` after its additive schema is installed.
Individual Staff email and opt-in Web Push use `application-staff-notice`.
The existing finite drain prefers `application-mail`, uses the same wake and
commit barrier for both, and closes the databases when neither queue is due.
Email shares the configured ZeptoMail pace. Push permits two starts per second.
Each Staff job allows three attempts, starting with a 30-second retry delay
and capped at 120 seconds. An ambiguous provider outcome is recorded as failed
without an automatic resend. The existing Mail replay command applies only to
`application-mail`.

Apply the matching Staff notice and subscription schema and restricted grants
before the migrator installs the separate queue. In a disposable rehearsal,
run as the existing queue-schema owner and verify both standard queues use
`job_common` with partition, notifications and heartbeat disabled.

The November 18 Case extension dispatches `staff_notice_delivery.notice_scope`
to its owning domain. Existing General Support and device-test deliveries use
the `general-support` default and keep their IDs; new Case deliveries use
`tax-filing-case` and email only. Before releasing this revised shared worker
or producer, register and rehearse the additive scope column/check, Case notice
table and restricted runtime column grants, even with Case notices disabled.
Shared worker claims and both domains' enqueue statements require `notice_scope`.
Preserve applied `0017` history; an existing database needs the reviewed ALTER
extension, not a replay of the portable draft's historical CREATE statements.
The [Case guide](../../apps/web/src/features/tax-filing-cases/README.md#staff-assignment-and-client-reply-alerts)
owns the domain producer, in-app read, flags and activation plan.

```sql
SELECT application_jobs.create_queue('application-staff-notice',
  '{"policy":"standard","partition":false,"notify":false}'::jsonb);
```

pg-boss 12.38.1 reuses `job_common` for a queue with `partition:false`, so the
current queue job and supervision privileges cover it. The new Staff delivery,
domain, and subscription grants are additive. The older one-queue activation
preflight requires a reviewed update before using it for this release.

| Setting | Use |
| --- | --- |
| `STAFF_NOTICE_DELIVERY_ENABLED=true` | Adds the distinct Staff queue to the drain when schema and grants are ready. Set on the compatible worker before enabling the Web producer. |
| `STAFF_WEB_PUSH_ENABLED=true` | Enables the separately opted-in browser delivery when set on the producer and worker. |
| `STAFF_WEB_PUSH_PUBLIC_KEY` / `STAFF_WEB_PUSH_PRIVATE_KEY` / `STAFF_WEB_PUSH_SUBJECT` | Canonical uncompressed public P-256 key, 32-byte private key, and a `mailto:` operational contact. Keep the private key only in worker runtime settings. |

Staff email rechecks the current recipient and allowed action before submitting.
Case dispatch checks the exact unrevoked support grant, current Case staff
eligibility, exact Workspace membership generation, retained source audit and
verified unchanged recipient address. It rechecks after rendering; a revoked
grant or changed generation is skipped, and regrant does not revive the old
alert. The email contains only generic wording and a protected conversation
link. English fallback is used until staff email-language preferences exist;
Case conversation language does not select the staff email language. An
ambiguous provider result or expired in-flight lease remains held without an
automatic resend. No Case Push dispatch is included.
Web Push also rechecks browser ownership, membership, the native session and
its unlocked absolute sign-in policy. The alert carries only generic notification
metadata. A recipient still needs current permission when opening Work. Closed or
superseded work and deleted or expired subscriptions are skipped. Browser
provider acceptance cannot confirm that a device displayed the alert.

Invalid enabled VAPID settings pause Push and emit a configuration event without
key material. The worker records queued Push attempts as configuration failures
while continuing Mail and verification delivery. Intentionally disabled Push is
recorded as skipped. Correct worker settings and restart before sending a fresh
test. Current work remains visible in Staff Workspace.

D-064 gates live ZeptoMail for both the fixed support mailbox and individual
Staff addresses. Before activation the owner must verify and approve a tested
founder-owned process covering bounce and complaint receipt, suppression and
bounded retry or review. Record matched Agent and inbox evidence separately.
[Feedback milestone](../../docs/architecture/ARCHITECTURE.md#6-workers-and-realtime-growth).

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
On the accepted release, an uncertain provider response or failed receipt write
holds the attempt for review. Recovery also holds expired sending leases and
older pending transport failures. Automatic retries continue for failures known
to occur before submission.
New receipts use `zeptomail:<request_id>`. The opaque delivery UUID is the
`client_reference` for Agent log lookup. It gives operators a correlation value
and carries no provider deduplication guarantee.
No claim of inbox delivery or exactly-once email is made.

Logs contain event/category/deliveryID only, without addresses, ticket IDs/text,
codes/ciphertext, credentials, provider errors or SQL parameters. `review inspect`
lists at most100 failed or ambiguous records and failed-job correlations. It is
an operator command, not a web dashboard or background replay. `review replay
<delivery-uuid> <expected-revision> <review-uuid> --acknowledge-duplicate-risk`
atomically requeues failed or expired ambiguous notices after explicit review.
On the accepted release the queue must retain a failed job or a completed job
with the review marker, with no live or queued attempt. Codes use resend.
Use the reviewed operator role and confirm target independently before execution.
No runtime worker grant implies replay permission.

## Case reply routing and trusted references

The November 20 local candidate sets Case customer notices' Reply-To to
`taxfilings@jambofinance.com`, retaining the configured From. General Support,
Staff/shared alerts and Auth keep their existing routing. Each Case submission
also carries its delivery UUID as `X-Jambo-Finance-Delivery-ID`. The sender
requires that UUID to equal `client_reference` before making a request. This
marker supports matching; it does not authenticate an email or replace its real
RFC Message-ID.

`case-outbound-reference.ts` provides a separate, unwired capture capability.
It reads an already accepted Case delivery, checks the original message's
sender, recipient, Reply-To, delivery marker and real RFC Message-ID, preserves
its exact bytes through the existing private raw-custody interface, and restores
the pinned version before recording an index entry. Capture failures retry
capture only: they cannot send email, change the accepted delivery or extend its
original expiry. Lookup restores and checks the pinned original again, supplies
Case's existing `CaseDeliveredReference` contract and retains ambiguity rather
than choosing a parent.

The concrete source is `createCaseProviderExportSource`: an operator-controlled
absolute directory owned by the process user, with no group/other permissions.
Files are regular, privately owned, mode 0600 and not symlinks. For each accepted
delivery, the operator independently obtains the **original .eml from Zoho** and
pairs it with the exact provider receipt and SHA-256 in:

- `<delivery-uuid>.eml`: the original bytes, at most 1 MiB.
- `<delivery-uuid>.json`: exactly `deliveryId`, `providerMessageId` and `sha256`.

The trusted composition supplies the directory, fixed source profile, separate
restricted database connection and private custody capability. It is not an
upload endpoint. Header matching and a self-authored manifest do not establish
provider provenance; that depends on the operator acquiring and pairing the
actual Zoho export. The source reads only the requested files and never deletes
them. This original-MIME path stays separate from the automatic metadata capture
below; it never fabricates an original from API metadata.

Zoho documents custom MIME headers and dashboard original-message downloads.
Its documented log APIs do not expose a raw-MIME acquisition route. Do not turn
API request IDs into RFC IDs or add an undocumented fetch endpoint.
[Send API](https://www.zoho.com/cpaas/help/api/email-sending.html) ·
[Original-message download](https://www.zoho.com/cpaas/help/processed-emails.html) ·
[Log API](https://www.zoho.com/cpaas/help/api/get-specific-email-log.html).

**Automatic provider references — local source, off by default.** Live read-only
API comparison against the controlled original passed all14 bindings, and saved
OAuth refresh reuse passed. The worker can now query the exact accepted Case
request and delivery ID, verify the real RFC Message-ID, Agent, sender, sole
recipient, timestamps and receiving-server event, then append typed
`zeptomail-api-rfc` evidence. It does not download or invent outgoing MIME.
Original-MIME evidence retains its separate real custody pins. Provider acceptance
and receiving-server delivery do not prove inbox placement.

The existing ignored development credential file is
`apps/worker/.env.development.local`. Production uses only the owner-operated
`/etc/jambo-finance/runtime/web.env` and `worker.env`; these seven new settings
belong only in worker settings:

| Setting | Contract |
| --- | --- |
| `ZEPTOMAIL_REFERENCE_CLIENT_ID` | Read-only OAuth client ID; part of the complete three-key bundle. |
| `ZEPTOMAIL_REFERENCE_CLIENT_SECRET` | Private matching secret; never log it. |
| `ZEPTOMAIL_REFERENCE_REFRESH_TOKEN` | Private token for exactly `Zeptomail.email.READ`. |
| `ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY` | Full three-part Agent marker, rather than the short dashboard ID. |
| `CASE_EMAIL_REFERENCE_CAPTURE_ENABLED` | Optional `true` or `false`; defaults off. |
| `CASE_EMAIL_REFERENCE_DATABASE_URL` | Separate restricted role on the same endpoint/database; explicit `sslmode=verify-full` required. |
| `CASE_EMAIL_REFERENCE_CAPTURE_SINCE` | Explicit valid UTC timestamp bounding eligible accepted deliveries; no automatic historical backfill. |

Every supplied value validates while off. The three credentials must be complete
if any is present; they can be staged without Agent/database/since while capture
is off. Enabling requires every setting above. The configured sender is reused;
there is no additional From setting. Access tokens stay in memory. The selected
client description is Jambo Finance Case Email Reference Reader; Zoho's visible
Self Client label has no supported rename control in the inspected UI.

Native pg-boss owns the separate `case-reference-capture` ID-only queue. Discovery
pages through unexpired accepted Case notices in the explicit activation window,
then reconciles at startup and after outbound work. Pending, held, failed,
skipped and expired sends do not become capture intent. Capture cannot send or
change a delivery's accepted receipt/expiry. The new queue retains native attempt
history longer than the seven-day eligibility window, preventing rediscovery
from resetting failed jobs. Ordinary sending continues if capture is unavailable;
mailbox counts continue to count outbound mail and Staff notices only.

Temporary failures use bounded native retries. Provider rate limits settle and
postpone the exact attempt atomically, preserving the later of native backoff and
Zoho's deadline, up to24hours. A committed cooldown survives a lost acknowledgement.
A fully rolled-back transaction cannot preserve a provider deadline that was not
written. Nonretryable evidence/authentication failures retain a capture review
outcome and generic log; they never replay an email. Incoming early replies use
Case Support's separately scoped waiting policy and same-transaction final lookup;
no live waiting defaults or Lark import are enabled here.

Before a future enabled release, the helper requires the actual config capability
and a bounded read-only readiness check for schema/constraints, narrow capture
rights and the installed schema46 queue. These checks create no resource and
make no provider request. The current table/queue/grants remain unregistered;
stored credentials are not an activated collector. Review installation and
capture-since/policy choices with Monorepo and Case before enabling.
[Provider proof and local acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#case-outbound-reference-capture-november-20) ·
[Deployment settings](../../scripts/ci/README.md).

`case-outbound-reference-repository.ts` appends to the independent
`tax_filing_case_email_reference` index. Its canonical Web schema and matching SQL
under `migrations/drafts` are **unregistered**. A future reviewed activation must
provide narrowly scoped SELECT/INSERT grants, and real custody storage/lookup
when the original-MIME evidence path is selected;
never expand the outbound worker role or use migration/Web credentials for this
capture. Existing delivery rows are read-only. The repository rechecks acceptance
after competing inserts and refuses conflicting original/receipt/profile data.
Each operation uses a bounded dedicated connection and closes it on cancellation.

Build Mail, Case mailbox and worker in that order in a private check tree. Use
synthetic fixtures; the normal suite makes no provider request. Named runs use
the existing root test menu:

```sh
pnpm test mail transport
pnpm test worker case-delivery
pnpm test worker case-references
pnpm test worker case-provider-references
pnpm test worker case-reference-capture
pnpm test worker case-reference-jobs
pnpm test worker case-reference-readiness
```

The native cases normally skip without a fixture. To include them, supply
`JAMBO_CASE_REFERENCE_TEST_SOCKET` only for an owned disposable, socket-only
PostgreSQL fixture named `/private/tmp/jambo-case-reference-fixture-<suffix>`,
port 55435 and owner `case_reference_fixture_owner`. The case refuses network
listeners, creates/drops its own synthetic database/role, compares canonical and
draft definitions, and tests constraints, restricted rights, concurrent exact
capture, ambiguity, lost write acknowledgement and lock-wait cancellation.
Never point it at a retained database. Expected: no email sent, accepted delivery
unchanged, one index entry per exact capture and zero capture connections left.
[November 20 evidence and cleanup](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#case-outbound-reference-capture-november-20).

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

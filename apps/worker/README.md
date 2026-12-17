# Application worker

The TypeScript worker sends queued application mail through ZeptoMail and drains
Staff notices through a private Unix socket. A supervised process checks the
queue at startup, on acknowledged wakes and at retry or expiry deadlines. An
idle worker closes its PostgreSQL pools and serves status without SQL. The
worker can also run an explicitly composed Case document processor.

## Build and run

From the repository root with the pinned dependencies installed:

```sh
pnpm --filter @jambo-finance/mail build
pnpm --filter @jambo-finance/case-mailbox build
pnpm --filter @jambo-finance/worker build
pnpm --filter @jambo-finance/worker start
```

Before startup, use the [worker settings example](../../infrastructure/worker.env.example)
and [protected deployment guide](../../scripts/ci/README.md#mail-worker-deployment).
An ordinary sender needs the approved worker database URL with verified TLS,
ZeptoMail settings, the shared delivery key and the canonical outbound origin.
The worker needs its own restricted database role. Web retains its Auth,
proof and wake-relay keys.

| Setting | Purpose |
| --- | --- |
| `MAIL_WAKE_SOCKET_PATH` | Absolute normalized Unix socket path of at most 100 bytes. Use the worker-owned 0700 directory, 0600 socket and shared Web/worker UID in deployment. |
| `MAIL_POLL_SECONDS` | Integer 1–300 for due jobs that cannot yet be claimed and for failure backoff. |
| `MAIL_WORKER_CONCURRENCY` | 1–32 concurrent jobs in the one sender process, default 1. |
| `MAIL_SEND_STARTS_PER_SECOND` | 1–100 ZeptoMail starts per second, default 1. Budget for direct Auth mail when choosing a rate. |

The migrator installs approved queue schema 46, `application-mail`, delivery
tables and narrow grants on the intended target before activation. The worker
starts pg-boss with `migrate:false` and `createSchema:false`. Use one sender
replica. Web and worker share `PUBLIC_APP_ORIGIN` and `MAIL_DELIVERY_KEY`.
A shared transaction lock makes the acknowledged wake wait for producer commit
or rollback. Deployments and local operations use the socket or the approved
Web wake relay. [Mail and wake contracts](../../packages/mail/README.md).

### Optional Case document processing

Case supplies a `documentProcessing` composition to `startWorker` with its
processing and reconciliation ports. Use `documentProcessingOnly: true` for
one isolated document lane without sender credentials. Mixed mode needs at
least two worker lanes and allows one local document task. Document-only mode
disables global pg-boss supervision and uses document attempt fences. Queue
installation is part of Case readiness. [Case guide](../web/src/features/tax-filing-cases/README.md)
· [Queue policy and claims](src/document-processing-jobs.ts).

For the shared development database, keep the existing local queue
`case-document-processing` and select `case-document-processing-hosted` for
the hosted development upload. Case must bind the same selected queue to the
upload transaction, the worker composition's `policy.queueName` and its
storage-scoped reconciliation. The hosted lane uses one processing slot and
the same singleton timing and retry policy. Both directions of queue refusal,
queue-specific claiming and observation, settlement and the named empty-queue
check passed two focused offline tests on December 17. The tests used fictional
jobs and simulated database connections. [Test result](../../docs/output/.tmp/document-queue-separation-YTvBRI0s/check.log).

Before enabling the hosted upload, the database owner must register the separate
queue on the selected development database, using the existing queue migrator
and unchanged local queue.

```sql
SELECT application_jobs.create_queue('case-document-processing-hosted',
  '{"policy":"singleton","partition":false,"notify":false,"expireInSeconds":180,"heartbeatSeconds":60,"retryLimit":2,"retryDelay":5,"retryBackoff":true,"retryDelayMax":15}'::jsonb);

SELECT name, policy, partition, notify, expire_seconds, heartbeat_seconds,
       retry_limit, retry_delay, retry_backoff, retry_delay_max, dead_letter
FROM application_jobs.queue
WHERE name = 'case-document-processing-hosted';
```

Inspect existing jobs and saved storage locations before starting the hosted
worker. Earlier jobs remain in their original queue. On rollback, stop new
hosted producers and use the hosted name in the empty-queue guard before
replacing the hosted worker. The fixture exercises this selection and retains
the original local default. The actual database registration, storage-scoped
producer and recovery integration, and first hosted upload require their own
coordinated checks.

For the two-file development rehearsal, install the optional
[queue owner SQL](../web/migrations/drafts/case-document-processing-two-files.sql)
and render `buildDocumentProcessingClaimGrantStatements` for only the document
queue role. Use compatible Web and Worker builds and set
`JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY=2` on the document-only worker. To return
to one file, stop that worker cleanly and start the compatible worker with the
setting unset. PostgreSQL caps current queue claims at two. Keep separate
operator rechecks outside this rehearsal. Normal mail settings stay independent.

### Staff Workspace notice delivery

`application-staff-notice` is separate from `application-mail`. Install the
reviewed schema, scoped notice columns, restricted grants and second standard
queue before releasing a worker that reads `notice_scope`, even when the Case
producer flag is off. Preserve applied [0017](../web/migrations/0017_general_support_staff_notices.sql)
history and use the registered [Case extension](../web/migrations/0020_tax_filing_case_staff_notices.sql).
The queue migrator uses the following definition in the reviewed rehearsal:

```sql
SELECT application_jobs.create_queue('application-staff-notice',
  '{"policy":"standard","partition":false,"notify":false}'::jsonb);
```

Enable `STAFF_NOTICE_DELIVERY_ENABLED` on the compatible worker before enabling
a Web producer. Push requires separate approval, `STAFF_WEB_PUSH_ENABLED` on both
producer and worker and valid VAPID settings. Keep the private VAPID key only
with the worker. Case staff alerts use email only and recheck the exact grant
and verified address. Shared notices and live Case import stay off pending
owner approval. [Case alert contract](../web/src/features/tax-filing-cases/README.md#staff-assignment-and-client-reply-alerts)
· [Staff rollout and recovery](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#staff-notice-two-queue-rollout).

## Delivery review

A worker records accepted submissions as `zeptomail:<request_id>` and uses the
delivery UUID as `client_reference` for investigation. It retries known
pre-submission failures. A timeout with uncertain submission, an ambiguous
response, a failed receipt write or an expired in-flight lease requires review.
Keep the original `CASE-0513699-K7M4` attempt held. Confirm the intended target
and use the reviewed operator role. The runtime role has no replay permission.

```sh
pnpm --filter @jambo-finance/worker inspect
pnpm --filter @jambo-finance/worker replay DELIVERY_UUID EXPECTED_REVISION REVIEW_UUID --acknowledge-duplicate-risk
```

Inspect lists at most 100 failed or ambiguous deliveries and their job
correlations. Review applies to eligible `application-mail` jobs with a saved
failed or review outcome and no active or queued attempt. Request a new
generation for a failed proof code. [Uncertain-delivery policy](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#uncertain-delivery-review).

## Case reply routing and trusted references

The local Case candidate selects the approved Case Reply-To, keeps the
configured From and supplies the delivery UUID in
`X-Jambo-Finance-Delivery-ID` and `client_reference`. The marker helps
correlate evidence. Case lookup requires the real RFC Message-ID.

The original-MIME source is a private, operator-owned directory. For each
accepted delivery, pair the original Zoho export as `<delivery-uuid>.eml`
(at most 1 MiB) with `<delivery-uuid>.json` containing only `deliveryId`,
`providerMessageId` and `sha256`. Use privately owned regular 0600 files
and exact private custody pins. The operator establishes provenance by
obtaining the real export. Keep ambiguous matches for review.

The read-only API collector uses its own complete OAuth bundle with
`Zeptomail.email.READ`, an exact Agent key, an explicit UTC capture boundary
and a separate restricted database role with `sslmode=verify-full`. It is off
by default. The separate `case-reference-capture` queue records verified
provider/RFC references from eligible accepted deliveries. It never resends
the original or creates MIME. Install its reviewed schema, queue and grants
and run its config and readiness checks before activation.
[Settings and release checks](../../scripts/ci/README.md#optional-automatic-case-reference-capture)
· [Provider and custody evidence](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#case-outbound-reference-capture-november-20).

## Checks

Use the build order above in an isolated check checkout. Select the existing
sections with `pnpm test --menu` or run them directly:

```sh
pnpm --filter @jambo-finance/worker test
pnpm test worker settings
pnpm test worker documents
pnpm test worker case-delivery
pnpm test worker review-ready
pnpm test worker replacement-needed
pnpm test worker filing-update
pnpm test worker document-request
pnpm test worker case-references
pnpm test worker case-provider-references
pnpm test worker case-reference-capture
pnpm test worker case-reference-jobs
pnpm test worker case-reference-readiness
```

The replacement check uses a captured sender. The worker checks the exact
open request, verified recipient and live delivery attempt before rendering
and again before sending. The notice links to that request and omits Reply-To.
On December 8, the eight replacement and ten review-ready worker checks passed.
The in-app rehearsal opened the exact fictional W-2 page from the captured
notice and confirmed the same request after reload.
[Disposable rehearsal and cleanup](../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-q1o22pmv/settlement.json)
For the ordinary joint W-2 replacement, the existing notice can address the
verified primary filer and link to that exact saved request. Case and Account
still need to apply the same current request, original file and assignment
checks on the Staff action, Client page and protected reader. Queue the notice
in the original request transaction. The Worker already sends this kind to
the private reader and needs no Case grants. Before connecting it, verify the
restricted Web role has the existing requested-page read and append rights.
[Case authority](../web/src/server/tax-filing-cases/ordinary-intake-authority.ts) ·
[Current replacement reader](../web/src/server/tax-filing-cases/intake.ts)

The review-ready check also covers the private reader reporting that it is
unavailable before submission. That attempt sends nothing and stays eligible
for a queue retry.
After the reader recovers, a new attempt checks the same saved notice and the
fake sender records it once. An uncertain submission remains held for review.

The document-request check covers one exact saved request, two current-event
reads, one captured email and refusal after the request or recipient changes.
The focused December 14 check passed. A claim for a different delivery could
not change that row, and malformed Case, request or attempt IDs stopped before
the protected reader. The check loaded the changed processor in memory and
used no socket or database.
The private reader separately checks a real local Unix connection using an
injected authority and a fictional sender. `CASE_NOTICE_READER_SOCKET_PATH`
opts the worker into the distinct Web-owned authority socket. It sends only
delivery kind, delivery ID and current attempt token. Leaving the setting
absent preserves the ordinary worker and the independent test-only capture
path. The release has a private mount and supplies the review-ready reader.
The ordinary approval producer is behind the default-off
`JAMBO_REVIEW_READY_MAIL_ENABLED` setting. On Web, `JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED=true`
also connects the ordinary Case request policy to the same private reader.
The reader checks the saved recipient through Case and then rechecks the
exact delivery attempt. On December 15, `pnpm test cases document-request-reader`
passed with fictional reads. It covered default refusal, missing policy,
the exact saved request, a denied recipient and an expired or changed attempt.
The joined December 15 check retained one ordinary request, one delivery and
one ID-only job on exact retry. The restricted Web reader returned the named
Client's exact link for the current attempt and refused the wrong token and
the completed request. The separate file upload and the checked Staff and
Client previews passed. Withdrawal was checked on the Client and Staff routes
after upload. The fixture closed.
[Account's joined result and command](../web/README.md#ordinary-private-file-request-check)

Run `pnpm test worker document-request-wake` with built Mail and Worker
packages, native PostgreSQL tools, and the retained fictional Staff receipt.
The December 15 check started an idle Worker against an empty fixture queue.
The Staff save woke it over the private socket. The exact retry kept one job,
and the Worker accepted one captured message with the correct link. In a second
fixture, revoking Case authority after the first read stopped delivery while
the request was still open. The job completed, the delivery was skipped, and
the capture count was zero. Both fixtures closed. The scoped run loaded current
Worker and Mail wake source in memory and blocked outbound connections.
[Local wake check log](../../docs/output/.tmp/document-request-wake-9TjeqCkb/native-check.log)

The filing-update check captures a notice for one saved federal practice
acceptance. Before capture, the Case service checks the same filing event,
verified Client, and grant to view the return. The email opens the protected
conversation and keeps the filing outcome inside the app.
On December 8, all eight filing worker checks passed. The local browser followed
one captured email through native sign-in to Federal — Accepted on the same
fictional Case. Replaying the acceptance kept the same receipt and one notice.
[Browser evidence](../../docs/output/.tmp/account-browser/run-8fVP1D/review.json)
For ordinary filing, Case still needs to enqueue on a newly saved federal
acceptance and supply a Web reader for that event, its retained transmission
and evidence, and the exact current Client grant. The existing Mail job and
Worker permissions cover the transport. Verify the restricted Web role can
read the manual filing records before enabling the notice.
[Manual filing event writer](../web/src/server/tax-filing-cases/manual-filing.ts)

The captured practice signing link reached the named fictional signer and the
exact unsigned Form 8879 after sign-in. The separate two-signer practice used
its own approved package and separate grants. Its invitation helper targets
only the spouse account. Inviting both signers from the ordinary Texas case
requires one current saved approval for that exact package and an authorized
invitation request for each named signer. Each capture must recheck the
recipient, grant, return version and unsigned form. Ordinary delivery also
needs a durable delivery record for retry across Worker restarts.
[Practice notice evidence](../../docs/output/.tmp/review-ready-mail-2026-12-07/verification.json) ·
[Journey's saved-case handoff](../../docs/output/.tmp/december-journey-phone-order-2026-12-06/question-map.md#december-16-joint-rehearsal-setup)

Native Case reference checks require a disposable socket-only PostgreSQL
fixture. Set `JAMBO_CASE_REFERENCE_TEST_SOCKET` to an owned
`/private/tmp/jambo-case-reference-fixture-<suffix>` fixture with port 55435
and owner `case_reference_fixture_owner`. Use synthetic data. The fixture
creates and drops its own database and role and refuses network listeners.

The same socket fixture enables the native `pnpm test worker documents` check.
It exercises two active files, refusal of a third, slot reuse and protection
against reclaiming a file still in progress. The [earlier 16 checks](../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-ak5haqug/settlement.json)
passed on PostgreSQL 18.7 with a controlled processor. After building, run
`node --test --test-name-pattern 'document readiness rejects|document rollback requires' apps/worker/tests/delivery.test.mjs`
from the repository root. Both checks passed separately with simulated database
replies. The private socket reported ready only after a successful queue check.
It withdrew readiness on failure and when the simulated clock reached the
definition expiry time. Release status checks use the dates already loaded
at startup. Before removing the scanner, pause queue
writers and run `node /app/check-mail-worker.mjs document-queue-empty` in the
selected document image. This read-only check requires a visible queue with
no created, retry or active jobs at that instant. An error blocks removal.
The focused tests used no scanner image, database server or cloud storage.

`pnpm test worker document-missed-wake` uses the shared disposable PostgreSQL
fixture. Use PostgreSQL 18 and allow just over two minutes for the configured
idle sweep. The December 11 check parked the worker with no open database
connections, enqueued one job without an arm or restart, and saw it complete
on its first attempt after a 120.106-second wait to claim. The processor callback
was controlled by the test. [Recovery result](../../docs/output/.tmp/document-missed-wake.M2NAa8IV/check.log).

[Document recovery verification](../../docs/output/.tmp/secure-upload-review-2026-11-25/local-app-integration/worker-connection-recovery/verification.json)
· [Historical Support queue rehearsal](../../docs/output/general-support-foundation-2026-11-08/g1c-result.json)
· [Owner release and inbox acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance).

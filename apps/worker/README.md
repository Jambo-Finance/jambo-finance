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
pnpm test worker case-references
pnpm test worker case-provider-references
pnpm test worker case-reference-capture
pnpm test worker case-reference-jobs
pnpm test worker case-reference-readiness
```

Native Case reference checks require a disposable socket-only PostgreSQL
fixture. Set `JAMBO_CASE_REFERENCE_TEST_SOCKET` to an owned
`/private/tmp/jambo-case-reference-fixture-<suffix>` fixture with port 55435
and owner `case_reference_fixture_owner`. Use synthetic data. The fixture
creates and drops its own database and role and refuses network listeners.

[Document recovery verification](../../docs/output/.tmp/secure-upload-review-2026-11-25/local-app-integration/worker-connection-recovery/verification.json)
· [Historical Support queue rehearsal](../../docs/output/general-support-foundation-2026-11-08/g1c-result.json)
· [Owner release and inbox acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance).

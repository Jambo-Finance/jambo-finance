# Database migrations

The [Drizzle journal](meta/_journal.json), numbered SQL and snapshots register
schema changes. Preserve applied SQL, snapshots and journal entries. The
[Drizzle generation config](../drizzle.config.ts) lists managed schema modules.
Startup does not migrate the database.

## Review and rehearse

1. Verify the target journal, tracked source and effective grants. Use the
   [operator guide](../scripts/apply-neon-development.md#plan-an-existing-target-release)
   to plan target and recovery checks before a retained-data rollout.
2. Register additive changes against the current tip, with matching SQL,
   snapshot and journal. See the [draft index](drafts/README.md) for proposals
   and source fixtures. Apply only registered changes.
3. Rehearse the upgrade on populated disposable data through the standard
   migrator. Verify rollback on an injected failure, retained data/object
   identity, exact history, no-op rerun and restricted runtime operations.
4. Coordinate matching application and worker source before an approved
   rollout. Use a direct connection as the dedicated migrator. The runtime
   role must not own tables, edit history or inherit release privileges.
   A configuration rollback must keep additive schema and retained records.

```sh
pnpm test migrations chain
pnpm test migrations case-history
pnpm test migrations staff-upgrade
```

See [database test setup and limits](../tests/database/README.md). These tests
run with disposable PostgreSQL. A pass proves the tested upgrade and rights
under the fixture's conditions.

## Practice flow migrations

`0028` registers exact page request and response history. `0029` registers
reviewed returns and their grants. `0030` supplies the Identity tables required
by the practice signer records in `0031`. `0032` adds four review-ready bindings
to existing mail delivery rows. `0033` adds the practice filing grants, exact
jurisdiction artifacts and append-only filing event history. `0034` adds
spouse-only Intake invitations and append-only command receipts. `0035` binds
each replacement-needed notice to its exact saved page request. `0036` admits
filing updates tied to one saved event and its exact Client grant. `0037` adds
exact document-original export grants and append-only authorization records.
`0038` records the custody decision for each exact uploaded version. The
defaults deny export until the custody operator records an eligible decision.
`0039` registers private file requests and their ordered slots. Slot links
must reference the same case and exact document version. The optional Web
profile can create the request and link its slots. Existing rows are preserved.
`0040` adds an optional short Staff instruction to the existing request. The
scoped Web profile can read it and set it when creating the request. It has no
permission to edit that instruction later.
`0041` admits document-request delivery for a protected Case and its named
Client. The delivery source is the saved request ID. Existing delivery fields
and permissions stay in place.
`0042` registers separately granted manual filing evidence and append-only
events. `0043` binds a fee agreement, opaque provider invoice and verified
settlement history to the exact approved return and payer. These tables keep
actual filing evidence and fee settlement separate from practice outcomes.
`0044` extends the existing upload metadata check to accept the private
release S3 path. Existing cases and upload receipts are preserved, and the
migration needs no new database grants.
`0045` registers the practice signing request bound to the exact signer
grant. It grants no access to the ordinary Web or Mail roles.
`0046` registers append-only fee evidence for invoice, checkout and
settlement verification. The explicit Web option reads only the required
fields and grants no write access to this evidence.
`0047` registers the approved Intake scope, the matching Case authority and
the append-only Staff handoff for the exact saved Send. The new tables grant
no public access. The explicit Web profile can read the matched authority
and record a handoff, while approval and evidence remain separately managed.
`0048` adds the assigned senior's completeness confirmation to the existing
preparation actions.

### Preparation quote history

`0049` is included in the development upgrade above. The
[quote events](0049_tax_filing_preparation_quote_history.sql) retain the
proposal, independent approval and named payer's acceptance. Two supporting
indexes bind the proposal to the same case, Send and completeness decision.
The optional [Web permission](../scripts/neon-runtime-profile.md#preparation-quote-history)
allows new records without edits or deletion. Other profiles are unchanged.

[0052](0052_tax_filing_founder_offer.sql) adds a direct founder offer.
The assigned founder sets the price once. The payer accepts that exact
record. Staff proposals still require a separate founder decision. A unique
index allows one price per case revision across both paths. The Case service
checks the actor's current authority. No new columns or permissions are needed.

Run `pnpm test migrations preparation-quote-history` with local PostgreSQL
tools. The [December 16 check](../tests/database/migration-chain.test.mjs#L120)
passed on disposable PostgreSQL 17.12. It preserved a Staff proposal,
approval and acceptance through a failed upgrade, rollback and successful
retry. A separate Web login recorded the $150 founder offer and its
acceptance. A new $165 price needed a new acceptance. Wrong payers, missing
or crossed references, Staff self-approval, duplicate prices and changes to
history were refused. The readiness check rejected 0051 for new founder
offers and accepted 0052. The two offline runtime checks also covered
reading saved prices with creation off. The temporary database was removed.

### Practice Form 8879 history

`0051` adds practice actions and completed-copy records. Use
`pnpm test migrations practice-flow` or, from `apps/web`,
`node --test --test-name-pattern='completed practice copy upgrade' tests/database/migration-chain.test.mjs`
for this upgrade alone. The December 15 check interrupted the upgrade
after the last statement. Both tables and the new history entry rolled
back. The successful upgrade and retry preserved the earlier account,
verification and original document tables, and exact migration history.
A role without explicit grants had no table or column access. The temporary
database was removed. The [Identity record](../../../docs/output/form-8879-requirements-preparation-2026-11-07/review.json)
covers the separate practice flow. The development upgrade does not enable live signing.

### Other practice permissions

Use the explicit Web and setup options in the [runtime profile](../scripts/neon-runtime-profile.md). The Mail
worker keeps its existing delivery permissions and receives no direct return
or Identity access. The base Identity tables grant no live reviewer access.

Run `pnpm test migrations practice-flow` with disposable PostgreSQL. It checks
the registered definitions, rollback, retained rows, a no-op retry and effective
roles. `pnpm test runtime-profile grant-shape` checks the grant renderer. Applying
the schema and grants to a retained database is a separate operation.

## Historical migration boundaries

- `0000`–`0003` are Auth history. `0004` creates Case foundations; `0005` and
  `0006` rename the same relations in place, including the corresponding
  creation audit action. `0006` uses explicit short foreign-key names for
  PostgreSQL's 63-byte identifier limit. Coordinate the old runtime's shutdown
  and matching replacement for the rename history; there are no compatibility
  views. Review effective grants after each release.
- `0007` adds passkey credential uniqueness, `0008` current session policy,
  `0009` Staff Workspace and `0010` the first two Case Intake tables. The
  [reviewed Intake changes](../README.md#normal-intake-submissions-and-staff-review)
  cover later question, version and submission registrations.
- Web permissions for historical Case foundations stay scoped to the
  operational columns: `staff_access.updated_at` for row locks, case revision
  and message-counter updates, and support-grant revocation fields. Apply the
  [runtime profile](../scripts/neon-runtime-profile.md) for current grants and
  separate roles. Trusted-server privileges still require current session,
  eligibility and exact membership or resource grants on every operation.

For the owner-local record of earlier rollout, see the
[development Intake activation](../../../docs/output/client-account-c1-2026-11-09/development-activation.json)
and the operator guide's initial release evidence. [Local case
setup](../scripts/prepare-local-tax-filing-cases.md) covers the separate synthetic
operator fixture.

## General Support Claim and Staff notices

The local release sequence extends the frozen `0000`–`0014` history.
`0015` admits the fixed Support mailbox notice in the existing mail queue.
`0016` adds Claim requests. `0017` adds Staff notices, browser subscriptions
and delivery rows. Staff notices can reference Claim, so that table comes
first. `0018` admits the separate Case mailbox notice. Account’s questions-only
`0019` was later applied in the November20 alpha;0021/0022 preserve its definitions. Staff reset
and the requester-language candidate remain separate.

Install the numbered SQL with its Drizzle journal and matching snapshots.
Render [Web grants](../scripts/general-support-permissions.mjs) and
[mail grants](../scripts/general-support-mail-permissions.mjs) after the new
relations exist. Use the existing queue owner to create the second queue
and verify both queue names, schema version 46, the shared `job_common`
table, and disabled partitioning, notifications and heartbeat. Use the
[worker procedure](../../worker/README.md#staff-workspace-notice-delivery).

Stage the compatible two-queue worker with the Claim-capable Web and the new
notice producers off. Save that release as the rollback target before enabling
new producers. On application rollback keep the additive schema, existing jobs
and the compatible worker. Restore the Web settings with the producers off
and keep the Admin assignment gate. An ambiguous delivery stays held. Verify
the protected runtime allowlist, saved settings and two-queue preflight before
asking the owner to apply any release. Treat Push activation as its own step.

Build the Mail and worker packages in a disposable checkout, then run
`pnpm test support-migrations registered-schema` and
`pnpm test support-migrations notice-rollback`. The latter uses a private
PostgreSQL 17+ socket, synthetic records and a fake sender. It checks injected
DDL failure, retained records, a no-op rerun, restricted roles and worker
restart with pending, expired in-flight and held jobs. Use
`pnpm test support-db signed-in` and `pnpm test support-db worker` for the
Claim authorization and worker wake checks. Live activation requires a separate
review of the exact release and the owner's approval.

The [owner command and saved-release rollback](../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#staff-notice-two-queue-rollout)
use the existing Mac release script and a checksum-pinned VPS helper package.

## Case assignment and client-reply notices

Registered source `0020_tax_filing_case_staff_notices` follows frozen0019.
It adds one retained Case notice table, restrictive foreign keys and indexes,
and `notice_scope` on the existing portable delivery table. Existing delivery
rows receive `general-support`; Case email uses `tax-filing-case`. It changes
no existing Intake definition, answer or receipt. Historical SQL/snapshots
remain immutable. Source preparation and database activation remain separate.

Use the existing test menu, `pnpm test support-migrations case-notice-schema`
and `pnpm test support-migrations case-notice-upgrade`. The first verifies the
selective snapshot and exact nine statements. The second runs the maintained
migrator against populated disposable0019, injected transactional failure,
no-op retry, retained jobs and effective restricted-role denials. It also
uses the actual Web queue function and restricted worker repository on that
migrated schema: one fake acceptance, exact enqueue/dispatch retries, and a
client-reply notice skipped after its exact grant is revoked. Prior pending,
held and device-test records/jobs remain unchanged.
`notice-rollback` remains pinned through0018 and tests the compatible shared
worker’s fake delivery, pending work, held ambiguous acceptance and idle pools.
`pnpm test cases notifications` owns domain authorization, exact retries,
revocation and future-column grant denial. These are local checks, not browser
latency or live delivery evidence.

Keep default Auth grants unchanged. Compose the reviewed General mail/Staff
delivery grants with the explicit Case supplement for named Web and worker
roles. The Web can append notice intent; the worker can read only its current
Case metadata and settle delivery lifecycle. Operator replay gains no Case
Staff-notice authority and cannot read ciphertext. Narrow grants do not remove
inherited broad rights; inspect effective privileges before any real apply.

Schema and scope-column grants must precede deployment of the matching shared
queue/worker, even with producers off. Application rollback retains the additive
schema, compatible worker, durable jobs and held sends. This candidate applies
nothing to Neon, changes no real flags and authorizes no live sends or release.

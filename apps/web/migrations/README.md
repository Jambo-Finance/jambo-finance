# Tax filing case migrations and release history

**November20 current development state:** registered0000–0022 is applied,
23 migration rows and45 public tables.0021 adds six versioned Intake/submission
tables with six limited Web grants; separately approved0022 adds one mock spouse-
permission history table and only SELECT/INSERT for the existing app role.
Guarded applies preserved predecessor definitions, row-version aggregates, ACLs/
defaults and queue metadata. No migration runs at application startup.
[Current Intake state and receipts](../README.md#normal-intake-submissions-and-staff-review)
records source/checks, normal ngrok activation and pending signed-in acceptance.
Do not replay completed migrations. Earlier dated paragraphs retain their scope.

**November9 retained development activation:** history now contains0000–0010.
After the owner's0009 Staff Workspace exercise, Auth completed the selected
single-initial founder1 client/Admin activation and applied0010 intake with
three narrow runtime grants. Two private populated PostgreSQL18.6 rehearsals,
preservation/permission checks and a native migration no-op rerun passed. See
`docs/output/client-account-c1-2026-11-09/development-activation.json` and the
current execution board. This does not activate submission/review/signing or
establish physical-device/mail/deployed acceptance. Earlier dated release
paragraphs and the original six-table permission description below retain their
recorded scope; current optional Workspace/intake rights are in the runtime profile.

**November8 development Neon application:** The owner authorized the reviewed
0000–0008 chain and restricted SQL service roles in project
`jambo-finance-development`, branch `development` (renamed from `production` with
the same branch ID/endpoint). Actual schema/history/ownership/effective rights
match the PostgreSQL18.6 rehearsal; rerun is no-op. Remote native Auth/case tests
passed and all synthetic records were removed. No real founder account or public
route was enabled, and the running app's local connection remains unchanged.
See [the initial release tool](../scripts/apply-neon-development.md) and
[cutover sequence](../scripts/neon-cutover.md). The following local-database
paragraphs retain their dated scope; this applies no new SQL migration and
rewrites no historical SQL/snapshot/journal entry.

**November7 local application:** the owner's existing development database now has
0004–0007 applied through the guarded Auth cutover, with a private backup/restore
rehearsal and unchanged Auth grants/data.0007 adds passkey credential uniqueness;
the earlier0006 review below describes Auth preservation before that intended
change. The six case tables were ungranted at that cutover. The later local case
milestone installed the narrow runtime profile below; its preparation, browser
verification and cleanup are owned separately. See the
[local case preparation guide](../scripts/prepare-local-tax-filing-cases.md) and
[Auth test guide](../src/features/authentication/authentication-guide.md#browser-local-and-neon-boundaries)
for the current prerequisites and historical smoke-runner boundary. Other
databases are unaffected.

The owner selected **tax filing case** for the tax-year/service record spanning
intake, documents, conversation, preparation, signatures, filing and follow-up.
The tax filing workspace is its screen; a tax return is the prepared artifact.

Preserve the committed migration history:

- `0000`–`0003` are Auth-owned history.
- `0004_case_foundation.sql` creates the six application tables under their original case names.
- `0005_filing_request_names.sql` renames those objects to filing-request names and converts `case.created` to `filing_request.created`.
- New `0006_tax_filing_case_names.sql` performs40 statements renaming those same objects to tax-filing-case names and converting only `filing_request.created` to `tax_filing_case.created` under its updated check.
- `0007` adds passkey credential uniqueness; `0008` adds current session-access policy.
- `0009_staff_workspace.sql` adds the four independent Workspace tables.
- `0010_tax_filing_case_intake.sql` adds the two intake tables and extends the audit action check.

Both rename migrations operate in place inside the official migrator transaction.
No table is recreated. Four explicit short foreign-key names avoid PostgreSQL's
63-byte limit, including the otherwise64-byte message-to-case relationship name.
All0000–0005 SQL/snapshots and their six journal entries remain byte-identical.
`meta/0006_snapshot.json` extends0005 and records that rename snapshot. Later
snapshots preserve the separate 0007 uniqueness and 0008 session-policy changes.

Current application tables are `staff_access`, `tax_filing_case`,
`tax_filing_case_client_access`, `tax_filing_case_support_grant`,
`tax_filing_case_message` and `audit_event`. Their reference column is
`tax_filing_case_id`. At the 0006 rename snapshot Auth's eight tables were unchanged; 0008 later adds
`sign_in_policy`, making nine Auth/policy plus six application tables. Current
Drizzle configuration lists the consumed schema modules; it is a generation input,
not an application-startup migration runner. No package was added.

The [chain test](../tests/database/migration-chain.test.mjs) covers the historical
rename/Workspace prefixes and current0000–0010 chain on PostgreSQL18 under a non-superuser migration owner
in fresh private fixtures. Restricted roles then
run founder preview/provisioning, creation, assignment, replies, workspace reads
and scoped lists. The [populated upgrade suite](../tests/database/migration-chain.test.mjs)
rehearses both0004→0005 and0005→0006 with synthetic retained records. It injects a
conversion failure to prove complete rollback, then checks successful retry,
physical identities, grants, constraints and an exact journal/no-op rerun.
[Test instructions and limits](../tests/database/README.md) own the current checks.
These fixtures contact no existing application database.

The web role must not own schema/tables, edit migration history or inherit release
or provisioning roles. Its unchanged application needs are:

| Table | Web permissions |
|---|---|
| staff_access | SELECT; UPDATE(updated_at) for row locks |
| tax_filing_case | SELECT, INSERT; UPDATE(revision,last_message_number,updated_at) |
| tax_filing_case_client_access | SELECT, INSERT for initial self-membership |
| tax_filing_case_support_grant | SELECT, INSERT; UPDATE(revoked_at,revoked_by_user_id,revocation_reason) |
| tax_filing_case_message, audit_event | SELECT, INSERT |

Drizzle includes defaulted insertable columns, so those five INSERT grants cover
the full table. Existing grants follow relation/column identities through0006;
new release grants must use current names. Timestamp UPDATE is a bounded write
privilege required for row-locking SELECT. These are trusted-server permissions,
not row-level tenant isolation: services still check current identity, eligibility
and exact membership/grants. No other application UPDATE, DELETE, TRUNCATE, schema
or history privilege is selected. Auth lifecycle grants and the narrower founder
operator remain separately reviewed.

Before an existing-database rollout:

1. Recheck actual journal, source, Auth dependency and the complete release.
2. Review target ownership, memberships, PUBLIC/default privileges, provider compatibility and credential separation.
3. Prove backup/restore, then stop old-name workers with routes closed. Use a dedicated release credential, apply reviewed migrations and deploy matching source before restarting. There are no compatibility views or mixed-version promises.
4. Apply only through a separately authorized release. Preview the real founder pair through controlled provisioning.

Auth action/MFA/idle policy, browser/localization, Origin/CSRF, document/mail gates
and whole-host RAM acceptance remain separate. This rehearsal grants no real
permissions, changes no existing database and opens no route.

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

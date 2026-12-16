# Migration drafts

## General support migration draft

`general-support.sql` and `general-support.snapshot.json` prepare the additive
general-support schema in [`src/database/general-support.ts`](../../src/database/general-support.ts).
They were generated with the installed Drizzle API from the actual
[`0010` snapshot](../meta/0010_snapshot.json) to the current combined schema.
The draft snapshot's `prevId` refers to `0010`; its existing twenty-one table
definitions are unchanged and it adds four general-support tables. The earlier
G1a draft branched from0008; this source draft supersedes that candidate.

This is a **draft, not an active migration**. It is absent from the active journal
and the main Drizzle configuration. It grants no permissions, approves no staff,
creates no guest-proof issuer and supplies no mail outbox or worker. G1b's ordinary
Staff approvals bind the current Workspace membership revision; current Workspace
Admin is the sole founder authority. Message contribution roles are recorded at
send time rather than inferred from the author's later account role. Do not run
this SQL against the development Neon branch or another existing application
database as part of this source batch.

The [Historical General Support draft rehearsal](../../tests/database/migration-chain.test.mjs)
uses a fresh private Unix-socket PostgreSQL fixture. It copies and applies the
actual saved `0000`–`0010` migrator prefix, seeds synthetic retained records,
applies the saved draft within a transaction and checks preservation of the
baseline table/column/constraint/index identities and data. It also injects a
partial-DDL failure to check rollback, then checks successful application and an
unchanged eleven-entry active migration history. These are the test's intended
checks; this README does not itself record a passing run or deployed acceptance.

Later activation needs a separately reviewed release: rebase against the then
current migration tip and source, select an active migration number, update its
snapshot/journal and Drizzle configuration together, review exact runtime rights
and current Admin authority, rehearse the populated upgrade,
and authorize the real target application. Existing migration files and their
historical snapshots must remain intact. Draft preparation does not perform
that activation, change the current data target or select a production cutover.


## G1c access and durable mail candidates

`general-support-mail.sql` adds five tables in14 statements after the exact saved
G1b candidate: browser reservations, challenges, hashed budgets, requester language
and delivery records. Its snapshot retains the G1b25 tables and adds five. It does
not absorb other owners' unregistered Staff/identity schema changes. Register an
ordered combined release against the actual migration tip later; the active
Drizzle configuration/journal are still unchanged by General.

`application-jobs.sql` is the exact pg-boss12.38.1/schema46 installer plus the one
precreated standard application-mail queue. The maintained installer contains its
own BEGIN/COMMIT and advisory lock. Execute it as a separate reviewed migration
step, never nest it inside an application migration transaction. Web/worker startup
performs no schema installation. The worker requires version46 and its existing
queue; producers insert ID-only jobs on the actual protected caller transaction.

The pure `general-support-mail-permissions.mjs` renderer separates web, worker and
owner-operated failure review/replay profiles. Worker coordination timestamps in
the library version table are distinct from its immutable schema-version column.
It has no Auth UPDATE, private factor/session read, ticket-history write/delete,
queue creation or schema creation rights. Real rights are not applied by rendering.
The existing web Auth profile retains its approved email_verified UPDATE; general
support adds no account verification authority or Auth grants.

Source-level and disposable acceptance is recorded in the current G1c receipt.
The saved migration rehearsal checks additive DDL rollback and preserved populated
objects/rows/journal; a passing fixture is not activation on development Neon.
Keys, current sender/quota/feedback acceptance, worker packaging and owner-controlled
publication remain separately reviewed release dependencies.

## General Support Claim and Staff notice release

The [registered release sequence](../README.md#general-support-claim-and-staff-notices)
supersedes the five SQL drafts. Keep Staff password reset as a separate candidate.

## Identity review

[0030](../0030_identity_review.sql) and [0031](../0031_identity_practice_authorizations.sql)
replace the Identity SQL drafts. The Identity service tests use these numbered
statements with their pinned 0010 baseline in a disposable database. See the
[practice flow check](../README.md#practice-flow-migrations) for the registered upgrade.

## Initial Case Intake

The saved `tax-filing-case-intake.sql` and snapshot were generated from
`0009`, preserving its nineteen tables and adding two intake audit actions.
The draft became [registered 0010](../0010_tax_filing_case_intake.sql) after
separate review. Its exact-retry command records the original result by actor
and request UUID. Replay still requires current session and Case admission.
Keep the saved SQL and snapshot as source history. Use the numbered migration
and journal for application.

## Versioned Intake and mock spouse permission

The registered0021/0022 successors are applied to development. The guided Intake,
version and submission SQL plus `0022_tax_filing_case_intake_spouse_permission.sql`
in this folder remain reviewed source references/disposable fixture inputs, not
additional retained-target commands. Use the immutable numbered migrations and
[current activation record](../README.md) rather than applying these drafts again.
Real spouse linking/consent/signing and live document custody remain separate.

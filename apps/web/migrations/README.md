# Filing request migrations: generated for review

`0004_case_foundation.sql` is immutable historical migration history following
Auth-owned `0003_session_references`. Its33 statements create the six application
tables using the original names. Do not edit or rename that committed SQL or its
snapshot. `0005_filing_request_names.sql` then performs40 statements to rename
tables, columns, constraints and indexes in place, and convert the stored
`case.created` audit label to `filing_request.created` under its updated check.
The official migrator wraps these changes in a transaction. No table is recreated.

The current record is a **filing request**; the screen is a **filing workspace**,
preparation follows a **filing workflow**, and a **tax return** is the artifact.
Current application tables are `staff_access`, `filing_request`,
`filing_request_client_access`, `filing_request_support_grant`,
`filing_request_message` and `audit_event`. Their reference column is
`filing_request_id`. Auth's eight tables and their identities remain unchanged.

`meta/0005_snapshot.json` records the14-table result; `_journal.json` adds0005
without modifying its earlier five entries. `drizzle.config.ts` keeps both Auth
inputs and adds four application modules. Configuration supplies generation input;
it does not migrate a database at application startup. No packages were added.

The [chain test](../tests/database/migration-chain.test.mjs) applies the complete
chain as a non-superuser migration owner in a fresh private PostgreSQL fixture.
Restricted credentials then run founder provisioning, creation, assignment, replies,
workspace reads and scoped lists. The [populated upgrade test](../tests/database/filing-rename.test.mjs)
seeds0004 records, injects a failure during0005 to prove complete rollback, then
retries successfully. It checks exact retained IDs/text/actors/microsecond times,
relation/index identities, column positions, existing grants, constraints and an
exact six-entry journal on no-op rerun. These tests contact no existing database.
See [test instructions and limits](../tests/database/README.md).

The web role must not own schema/tables, edit migration history or inherit release
or provisioning roles. Its current application needs are:

| Table | Web permissions |
|---|---|
| staff_access | SELECT; UPDATE(updated_at) for row locks |
| filing_request | SELECT, INSERT; UPDATE(revision,last_message_number,updated_at) |
| filing_request_client_access | SELECT, INSERT for initial self-membership |
| filing_request_support_grant | SELECT, INSERT; UPDATE(revoked_at,revoked_by_user_id,revocation_reason) |
| filing_request_message, audit_event | SELECT, INSERT |

Drizzle includes defaulted insertable columns, so those five INSERT grants cover
the full table. Existing grants follow relation/column identities through0005;
release scripts must use the current names for newly issued grants. Timestamp
UPDATE is a narrowly bounded write privilege required for PostgreSQL row locks.
These are trusted-server privileges, not row-level tenant isolation: services
still derive identity from Auth and check each current membership/grant. No other
application UPDATE, DELETE, TRUNCATE, schema or history privilege is selected.
Auth lifecycle grants and the narrower founder operator remain separately reviewed.

Before any existing-database application:

1. Recheck Auth checkpoint, actual journal and source against the complete release.
   A commit does not apply SQL or open routes.
2. Review target ownership, effective memberships, PUBLIC/default privileges,
   credential separation and provider compatibility.
3. Prove backup/restore. Use a dedicated release credential with routes closed;
   stop old-name application workers before0005 and deploy matching source before
   restarting. There are no compatibility views or mixed-version promises.
4. Apply only through a separately authorized release. Preview the real founder
   pair through its own controlled provisioning process.

Auth action/MFA/idle policy, browser/localization, Origin/CSRF, document/mail gates
and whole-host RAM acceptance remain separate. No real permissions or existing
application database were changed by this rehearsal.

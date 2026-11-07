# Case foundation: generated for review

`0004_case_foundation.sql` follows Auth-owned `0003_session_references`. It creates
six tables: staff eligibility, filing cases, client membership, support grants,
messages and typed audit events. Its33 statements add six tables (with checks and
unique constraints),15 foreign keys and12 indexes. It changes no Auth table and
contains no founder IDs, data inserts, grants or destructive rollback.

`meta/0004_snapshot.json` records the resulting14-table schema; `_journal.json`
appends its ordered entry. `drizzle.config.ts` preserves both Auth schema inputs
and adds the four case modules. The configuration is a generation input, not an
application-startup migration runner. No packages were added.

The [chain test](../tests/database/migration-chain.test.mjs) uses the installed
Drizzle migrator against a new private PostgreSQL fixture. It first applies the
four Auth files as a distinct migration owner, then this case file; verifies
unchanged Auth physical schema and source snapshots; and checks exact journal
hashes/timestamps and a no-op rerun. It exercises the existing founder tool and
case services under restricted credentials. [Test instructions and limits](../tests/database/README.md)
describe the complete123-test run and temporary-role grants.

The normal web role must not own schema/tables, edit migration history or inherit
the migration/provisioning roles. Case-only needs are:

| Table | Web permissions |
|---|---|
| staff_access | SELECT; UPDATE(updated_at) for row locks |
| filing_case | SELECT; UPDATE(revision,last_message_number,updated_at) |
| case_client_access | SELECT |
| case_support_grant | SELECT, INSERT; UPDATE(revoked_at,revoked_by_user_id,revocation_reason) |
| case_message, audit_event | SELECT, INSERT |

No other case UPDATE, DELETE, TRUNCATE, schema or history permission is selected.
Drizzle's INSERT includes defaulted columns, requiring INSERT on all columns of
the three append tables. This does not give staff authority: server services still
derive the actor from Auth and check current capabilities and exact case grants.
Auth's own lifecycle grants need separate review; the fixture's Auth CRUD profile
is not a production installation. The founder operator has explicit-column INSERT
and timestamp lock privileges, separate from the web role.

This is a review artifact, not rollout approval. Before any real application:

1. Auth checkpoint `64ab231` contains the reviewed0003 dependency and runtime.
   Recheck the complete chain against the release source; do not rewrite existing
   migration history. A commit does not apply SQL or open Auth routes.
2. Review the target's actual Auth migration history, effective role memberships,
   PUBLIC/default privileges, ownership and provider compatibility.
3. Prove target backup/restore and use a dedicated release credential. No startup
   migration and no destructive down migration is selected.
4. Apply only through a separately approved release step, with routes still closed.
   Provision the reviewed real founder pair through its own preview/apply approval.

Auth resource policy, rotation-group logout, UI/localization/browser acceptance,
route Origin/CSRF controls and relevant mail gates remain separate exposure work.
No existing database was contacted and no real permissions were granted by this
rehearsal. The tests do not establish whole-host RAM or platform readiness.

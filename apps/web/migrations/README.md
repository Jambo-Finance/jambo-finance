# Tax filing case migrations and release history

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
rename prefixes and current0000–0008 chain under a non-superuser migration owner
in fresh private fixtures. Restricted roles then
run founder preview/provisioning, creation, assignment, replies, workspace reads
and scoped lists. The [populated upgrade suite](../tests/database/tax-filing-case-migrations.test.mjs)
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

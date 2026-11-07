# Filing request database checks

Run from `apps/web` using the repository's existing Node runtime and dependencies:

```sh
pnpm exec node --test tests/database/filing-request-schema.test.mjs
```

Requires existing PostgreSQL server tools (`initdb`, `pg_ctl`, `postgres`). The
fixture tries `pg_config --bindir`, then conventional PostgreSQL 17 locations.
`FILING_REQUEST_SCHEMA_POSTGRES_BIN` can point to another existing server-tools directory.
Missing tools cause a clear failure; this test never installs them.

The fixture creates a private temporary cluster with no TCP listener and a
synthetic role. It ignores application database URLs and environment files. Before
creating tables it verifies the actual data directory, database, role and Unix
socket connection. It compiles the current schema modules in memory and uses the
installed Drizzle Kit API to render DDL for this new fixture only. No migration
file, migration journal, existing database or app configuration is changed.
Cleanup stops PostgreSQL before removing the directory. A failed shutdown retains
the directory for investigation. Abrupt process termination may also require
manual cleanup of the reported `/tmp/filing-request-schema-*` directory.

The schema suite provides database integrity checks. It does not establish current-session
authorization, founder-only management, secure request handling or the future
reply/revocation lock ordering. The eligibility predicate and transaction rollback
examples exercise SQL behavior, not an implemented application service. Runtime
append-only privileges remain a deployment task; the restricted test role proves
only the proposed privilege pattern inside the disposable fixture.

The four filing request schema files are now registered in `drizzle.config.ts` after both
Auth inputs. Immutable `0004_case_foundation` creates the historical foundation;
`0005_filing_request_names` renames its tables, columns, constraints, indexes and
stored creation-audit label in place. Both are rehearsed only in disposable
databases. Real application of migrations, routes,
UI, email and attachments remain subsequent steps.
The filing request services below are now separately implemented/tested. Auth source remains owned
by the Auth track.

## Filing request permissions and races

```sh
pnpm exec node --test tests/database/filing-support.test.mjs tests/database/filing-request-schema.test.mjs
```

Read the [service walkthrough](../../src/server-adapters/filing-requests/README.md).
`filing-support.test.mjs` calls actual assignment, revocation, reply and read
services through `runtime.mjs`. The runtime compiles trusted TypeScript in memory
and replaces production database/server entry imports only inside its test loader.
It creates signed-cookie sessions through installed Better Auth, uses native
session handlers plus the current session-reference adapter/transaction wrappers,
tracking and logout-confirmation plugins, and blocks external
HTTP/email. No application environment or database URL is read.

Fixture Auth uses current authenticationOptions, schema and Drizzle adapter. It
omits other server.ts hooks/Next lifecycle and disables rate limiting for deterministic
checks. This does not establish all configured Auth/browser or MFA/idle/action-policy
acceptance. Query observations capture SQL/backend IDs, never bound credentials.
Runtime cleanup restores instrumentation/network functions before PostgreSQL cleanup.
Races verify pg_blocking_pids before releasing known lock holders. Polling observes
the database; it never chooses the winner.

The fixture keeps its Auth instance and control-session preparation private.
`native(method, person)` targets that seeded person's session; an independent
same-user control session is prepared during seeding, before race locks are held.
Only helpers used by the maintained suites are returned by the runtime.

The current logout constructor is
`confirmLogout(authenticationDatabase, runAuthenticationTransaction)`. The fixture
passes the same transaction-bound facade/runner used by reference creation. This
keeps native group deletion and confirmation on its transaction before success is
returned. A plain database-only call no longer matches Auth's contract. These filing request
tests verify subsequent denial and both reply/logout lock orders; they do not
replace Auth's broader rotation, factor-replacement or cutover acceptance.

Coverage includes manager-only assignment/self-pickup, eligibility/grant generations,
revoked retries, bounded pagination/DTOs, concurrent idempotency, grant/staff revocation
winner orders, native single/all/other-session revocation in both orders, expiry
during waits/final completion, and rollback through fixture-only audit failures.
Staff suspension/client membership changes use explicit fixture writers, not
implemented administration/policy services. The combined suites pass45 checks plus
two parent tests (47 total). These have been rerun against the latest eight-table
Auth schema and reference writer. Auth and filing request routes remain closed.

## Controlled founder provisioning

```sh
pnpm exec node --test tests/database/founder-provisioning.test.mjs
```

The [operator runbook](../../scripts/provision-founders.md) explains the tool and
private manifest. This suite has28 checks (29 Node tests including its parent).
It uses SELECT-only preview and narrowly privileged provisioning LOGIN roles,
synthetic opaque Auth IDs and deliberately fake migration-history rows inside a
fresh private cluster. No migration file or existing database is used.

Checks include no-write default preview, explicit CLI apply/retry against synthetic
accounts only, target/schema/history and unsafe-role rejection, retained bootstrap
history, no silent promotion/reactivation/revision reset, rollback of both founders,
and competing same/different-pair attempts with observed advisory-lock waits.
Fixture-only SCRAM authentication proves PGPASSWORD and password-file fallback
cannot replace the dedicated credential source. The private HBA/password changes,
roles, grants and all records disappear with the fixture. Real TLS/provider access,
reviewed target manifests and full Auth exposure acceptance remain separate. The
new chain suite supplies actual migration-history integration evidence below.

## Real migration chain and restricted runtime

```sh
pnpm exec node --test tests/database/client-filings.test.mjs tests/database/migration-chain.test.mjs tests/database/filing-request-schema.test.mjs tests/database/filing-support.test.mjs tests/database/founder-provisioning.test.mjs
```

The earlier five-suite milestone passed150 Node tests. The current seven-suite
run passes192 (185 child checks and seven parents), with none skipped. The
chain suite now has49 child checks plus its parent. It starts an empty verified fixture,
applies actual0000–0003 using Drizzle's installed migrator as a non-superuser
migration owner, captures Auth's physical schema, then applies0004–0005. It checks
unchanged Auth columns/defaults/constraints/indexes,14 tables, exact SQL hashes/
timestamps in the real journal, migration rerun, and zero source/snapshot drift.

Separate restricted LOGIN roles run default founder preview, synthetic apply and
retry, then native sign-in → own draft → founder assignment → staff/client reply →
client read → revocation. The runtime cannot promote staff, update/delete/truncate
membership or filing request identity/workflow,
rewrite retained grant fields/messages/audits, alter schema/history or switch to
the operator/owner. PostgreSQL errors must be42501, not an unrelated constraint
failure. Missing audit INSERT rolls back the reply/counter. Native presented-session
revocations deny subsequent reads/replies; reference-insert failure leaves no new
native session. Broader rotation-group logout, MFA/idle/browser policy and replacement
inheritance are not established by this suite.

The fixture grants Auth lifecycle CRUD only on its eight Auth tables so the actual
library can create/revoke synthetic sessions. This is test setup, not approval of
production Auth grants. Filing request privileges are separately bounded: SELECT on all six;
UPDATE(updated_at) on staff_access for row locks; limited filing request-counter/revision and
grant-revocation updates; INSERT on filing request/membership/grant/message/audit. Installed
Drizzle emits all insertable columns (including DEFAULT), so those five INSERT
grants cover the whole table. The earlier migration-review README's privilege table
describes the prior assignment/reply milestone; this is the current creation profile.
The operator tool uses explicit columns and keeps its narrower grants.
Timestamp UPDATE is a documented small write permission, not literally read-only.

These are trusted-server permissions, not database row-level filing request isolation. The
services still check the signed session and each actor's current filing request access.
Fixture owner validates data_directory; runtime verifies its own login/database/
private socket without global settings privileges. Auxiliary cleanup is bounded;
PostgreSQL shutdown runs even if a connection fails to drain. No app environment,
existing database, real founder, email or external HTTP is used. See the
[migration review](../../migrations/README.md) before any separately authorized rollout.

## Client creation and replies

`client-filings.test.mjs` adds24 checks plus its parent. It calls actual creation and
client-reply services through signed native sessions. Coverage includes self-only
DRAFT creation, actor-scoped UUID retries, changed-year conflict, concurrent retries,
atomic filing request/membership/two-audit rollback, exact client generations, canonical text,
duplicate sends, shared staff/client sequence, expired/revoked sessions and both
client-revoke/reply winner orders. One observed filing request-lock wait covers revoke AND
regrant before an old saved-message retry resumes; active membership alone cannot
let that request pass. The final-write expiry check proves counter/message/audit
rollback. Suspended staff retain separately granted own-client access.

Membership administration remains test-only: writers lock user then filing request and
increment revision on revoke/regrant. Support managers gain no membership-revocation
authority. The expanded chain uses actual createFilingRequest instead of owner SQL for filing request
setup and proves missing membership INSERT permission rolls creation back. The client increment needed no Auth/schema/package/migration-file changes; the
later semantic rename adds0005. Neither changes an existing database here.

## Scoped lists and refreshed workspace permissions

`filing-inbox.test.mjs` has32 child checks plus its parent. It exercises actual
`listFilingRequests` and `readFilingWorkspace` services: separate client/staff/manager
scopes, exact current eligibility and grants, independent management/staff/client
reply hints, no domain writes, minimized metadata, invalid input, bounded pages,
UUID ties and PostgreSQL microsecond cursors. Independent connections observe both
winner orders for membership/grant revocation, staff suspension and all four native
session deletion handlers. Post-wait/final expiry denies stale responses. The
restricted-role chain also verifies list and workspace permission projections.
These are server-service checks, not implemented queue/workspace UI or roster names.

## Populated semantic upgrade

`filing-rename.test.mjs` has seven child checks plus its parent. It migrates an empty
private fixture through historical0004, seeds old-name synthetic records, captures
physical identities and grants, then runs0005. An injected failure first proves
all names/data/catalog/journal roll back; success preserves records, timestamps,
relation/index OIDs, column positions and SELECT privileges. It checks retained
constraints, absent old names, snapshot alignment and exact migration rerun.
The old SQL identifiers inside this test describe its historical input, not current
application definitions. No real database, real founder or production role is used.

Run all seven maintained suites from `apps/web`:

```sh
pnpm exec node --test tests/database/filing-request-schema.test.mjs tests/database/filing-support.test.mjs tests/database/client-filings.test.mjs tests/database/founder-provisioning.test.mjs tests/database/migration-chain.test.mjs tests/database/filing-inbox.test.mjs tests/database/filing-rename.test.mjs
```

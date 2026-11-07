# Browser-case database checks

Run from `apps/web` using the repository's existing Node runtime and dependencies:

```sh
pnpm exec node --test tests/database/browser-case-schema.test.mjs
```

Requires existing PostgreSQL server tools (`initdb`, `pg_ctl`, `postgres`). The
fixture tries `pg_config --bindir`, then conventional PostgreSQL 17 locations.
`CASE_SCHEMA_POSTGRES_BIN` can point to another existing server-tools directory.
Missing tools cause a clear failure; this test never installs them.

The fixture creates a private temporary cluster with no TCP listener and a
synthetic role. It ignores application database URLs and environment files. Before
creating tables it verifies the actual data directory, database, role and Unix
socket connection. It compiles the current schema modules in memory and uses the
installed Drizzle Kit API to render DDL for this new fixture only. No migration
file, migration journal, existing database or app configuration is changed.
Cleanup stops PostgreSQL before removing the directory. A failed shutdown retains
the directory for investigation. Abrupt process termination may also require
manual cleanup of the reported `/tmp/case-schema-*` directory.

The schema suite provides database integrity checks. It does not establish current-session
authorization, founder-only management, secure request handling or the future
reply/revocation lock ordering. The eligibility predicate and transaction rollback
examples exercise SQL behavior, not an implemented application service. Runtime
append-only privileges remain a deployment task; the restricted test role proves
only the proposed privilege pattern inside the disposable fixture.

The four schema files deliberately are not added to `drizzle.config.ts` yet.
Deployment migrations, routes, UI, email and attachments remain subsequent steps.
The case services below are now separately implemented/tested. Auth source remains owned
by the Auth track.

## Case-service permissions and races

```sh
pnpm exec node --test tests/database/case-services.test.mjs tests/database/browser-case-schema.test.mjs
```

Read the [service walkthrough](../../src/server-adapters/cases/README.md).
`case-services.test.mjs` calls actual assignment, revocation, reply and read
services through `runtime.mjs`. The runtime compiles trusted TypeScript in memory
and replaces production database/server entry imports only inside its test loader.
It creates signed-cookie sessions through installed Better Auth, uses native
session handlers plus the current logout-confirmation plugin, and blocks external
HTTP/email. No application environment or database URL is read.

Fixture Auth uses current authenticationOptions, schema and Drizzle adapter. It
omits other server.ts hooks/Next lifecycle and disables rate limiting for deterministic
checks. This does not establish all configured Auth/browser or MFA/idle/action-policy
acceptance. Query observations capture SQL/backend IDs, never bound credentials.
Runtime cleanup restores instrumentation/network functions before PostgreSQL cleanup.
Races verify pg_blocking_pids before releasing known lock holders. Polling observes
the database; it never chooses the winner.

Coverage includes manager-only assignment/self-pickup, eligibility/grant generations,
revoked retries, bounded pagination/DTOs, concurrent idempotency, grant/staff revocation
winner orders, native single/all/other-session revocation in both orders, expiry
during waits/final completion, and rollback through fixture-only audit failures.
Staff suspension/client membership changes use explicit fixture writers, not
implemented administration/policy services. The combined suites pass45 checks plus
two parent tests (47 total). Routes, packages and migration configuration remain
closed/unchanged by this step.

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
reviewed target manifests, actual migration-chain and full Auth exposure acceptance
remain separate.

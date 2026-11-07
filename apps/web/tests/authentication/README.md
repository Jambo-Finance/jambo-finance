# Authentication database checks

Run from the repository root with the existing dependencies:

```sh
pnpm --filter @jambo-finance/web test:auth
pnpm --filter @jambo-finance/web test:auth logout
```

The default runs all seven suites. Select one with `verification`, `cancellation`,
`challenges`, `versions`, `session`, `recovery-codes` or `logout`.

Requires existing PostgreSQL server tools. The runner checks `pg_config`, then
conventional PostgreSQL 17 locations. `AUTH_TEST_POSTGRES_BIN` can point to another
installed tools directory. Nothing is installed by these tests.

Each suite gets a fresh private PostgreSQL cluster with a Unix socket and no TCP
listener. Application database URLs, private environment files and cloud
credentials are never loaded. The runtime verifies the actual cluster directory,
socket, role and database before applying the committed Auth migrations there.
No existing database is queried or migrated.

The current application Auth modules are compiled into that temporary directory
using the existing Drizzle Kit tooling. The installed Better Auth handlers,
Drizzle adapter and application hooks run against synthetic accounts and codes.
Email and external HTTP are blocked. Next's request lifecycle is isolated and
rate limiting is disabled for deterministic endpoint checks. Race cases observe
independent PostgreSQL backends with `pg_blocking_pids`; not every case is a race.

Generated bundles disappear with the fixture. Latest source-hashed JSON reports
go to ignored `apps/web/test-results/authentication/`; no generated code or reports
belong in Git. Shutdown is confirmed before deleting fixture data. A shutdown
failure retains and reports the directory for investigation.

These checks preserve incomplete-enrollment acknowledgement, exact recovery-code
batches, factor/version concurrency, pending-only setup cancellation, current
session/revocation ordering and confirmed presented-session logout. Explicit
fixture-only factor invalidation is not a product recovery workflow. A synthetic
provider callback tests native logout redirect handling without configuring a
provider or making a network request.

They do not establish browser/device acceptance, enabled rate limiting, live mail,
idle/recovery resource restrictions, current-factor action assurance, complete
authenticator replacement, session-rotation lineage or all-device logout. Auth
routes remain closed. Case-service/schema tests are owned separately in
`tests/database/`.

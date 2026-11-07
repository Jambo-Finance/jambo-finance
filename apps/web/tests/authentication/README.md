# Authentication database checks

Session-reference creation and group logout have offline contract checks:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/session-reference-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/group-logout-offline.mjs
```

These build the actual Auth modules and Drizzle SQL with the existing tooling,
using a recording client to simulate transactions/savepoints and failures. They
do not open a database, apply migrations, load private settings or prove actual
PostgreSQL rollback, contention or browser-cookie behavior. Migration0003 remains
unapplied to the existing development database. The database suites below apply
the saved SQL only inside their new disposable clusters.

The group suite checks exact sign-in-group revocation, retained-reference retry,
unchanged independent groups/accounts, final-commit ownership, simulated rollback
and commit uncertainty. Its real Better Auth HTTP/direct API case checks signed
cookies, native validation, withheld headers after failure and retry/provider
redirect behavior using synthetic in-memory data. All network access is blocked.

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
socket, role and database before applying the current saved migrations there
(currently0000–0004, including the case foundation).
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
Each selection also writes a `*-fixture-cleanup.json` receipt confirming the
actual shutdown and directory removal. A two-minute child timeout bounds each
suite; the runner still attempts shutdown before removing a timed-out fixture.

These checks preserve incomplete-enrollment acknowledgement, exact recovery-code
batches, factor/version concurrency, pending-only setup cancellation, current
session/revocation ordering and group logout. The logout selection adds focused
[rotation cases](./logout-rotation-cases.mjs) and [real SQL failures](./logout-failure-cases.mjs):

- Both account-lock orders for initial TOTP verification and pending cancellation,
  through in-process HTTP and direct API calls, with actual blocked-backend evidence.
- Uncommitted child invisibility, committed child proof/expiry/reference inspection,
  retained A/B/C lineage, missing references and parent expiry during a row-lock wait.
- A delayed rotation response after actual commit, modeled with the fixture cookie jar.
- Fixture-only triggers that raise PostgreSQL errors during reference insertion or
  session deletion, followed by actual rollback, withheld cookies and successful retry.
- Native/helper/confirmation statements and transaction completion on one backend.

The November7 run passes172 cases across all seven suites, including40 logout
cases with10 independently observed lock waits and5 real SQL-error cases. Passing
denial/failure cases can print expected native `SERVER_ERROR` messages; the assertions
check the required rejection and unchanged/rolled-back state.

Explicit fixture-only factor invalidation is not a product recovery workflow. A synthetic
provider callback tests native logout redirect handling without configuring a
provider or making a network request.

They do not establish browser/device acceptance, enabled rate limiting, live mail,
idle/recovery resource restrictions, current-factor action assurance, complete
authenticator replacement, untested rotation paths or all-device logout. The Auth
fixture runs as its cluster owner and applies SQL directly; it does not certify
production runtime grants or the Drizzle migration journal. The separate case-chain
rehearsal owns those tested role/journal contracts. Delayed cookie delivery is an
in-process response-order test, not an actual browser or transport-failure test. Auth
routes remain closed. Case-service/schema tests are owned separately in
`tests/database/`.

# Database and operator checks

These tests use existing Node dependencies and PostgreSQL server tools. Most create
private disposable Unix-socket clusters and reject application targets before DDL.
Some explicitly named acceptance drivers can write to the reviewed development
Neon; keep that boundary visible. No test result here establishes live tax readiness.

## Disposable source and migration checks

From `apps/web`:

```sh
pnpm exec node --test tests/database/tax-filing-case-schema.test.mjs
pnpm exec node --test tests/database/migration-chain.test.mjs tests/database/tax-filing-case-migrations.test.mjs
```

The fixture checks `pg_config`, then conventional PostgreSQL installations.
`TAX_FILING_CASE_SCHEMA_POSTGRES_BIN` can select an existing tools directory;
nothing installs binaries. It ignores app URLs/env files, verifies actual socket,
role/database/data directory before DDL, and stops its own server before removal.
A failed shutdown retains the directory. Abrupt termination may require inspecting
the reported fixture; never delete an uncertain live cluster.

The registered chain and intake suites require actual PostgreSQL18 server tools
to match the development target. Set `TAX_FILING_CASE_SCHEMA_POSTGRES_BIN` to an
existing directory containing `postgres`, `initdb` and `pg_ctl`, then run:

```sh
pnpm exec node --test --test-concurrency=1 tests/database/migration-chain.test.mjs tests/database/tax-filing-case-intake.test.mjs
```

The intake checks exercise the Dashboard's opt-in progress count with the
legacy draft list, saved zero dependents and revoked case access. Counts include
only persisted answers and the list makes no intake writes.

A PostgreSQL18 `psql`/`pg_dump` installation alone does not supply a matching
server; an installed PostgreSQL17 server is not a substitute for this rehearsal.
Tests do not download or install tools. The operator-local tool prefix and its
provenance are recorded in `docs/output/client-account-c1-2026-11-09/postgres18-tooling.json`.

| Suite/family | Distinct purpose |
|---|---|
| `tax-filing-case-schema.test.mjs` | Current generated schema constraints and integrity; not proof that migrations reproduce that schema. |
| `migration-chain.test.mjs` | Saved ordered SQL/journal, current snapshot agreement, restricted migrator/runtime/operator roles and actual case flow; no existing DB. |
| `tax-filing-case-migrations.test.mjs` | Populated 0004→0005→0006 rename/data/physical identity/grant preservation and atomic rollback/retry. |
| `tax-filing-case-services.test.mjs` | `Client writes`, `Staff writes`, `Inbox` and `Support team` cover Case services. `Conversation facade`, `Staff route` and `Account route` use native cookies and restricted disposable logins. `HTTP transport` uses synthetic dependencies. |
| `general-support-services.test.mjs` | `Signed-in service` and `Guest service` cover admission and proof. `Base schema` and `Guest schema` check generated constraints. `Delivery`, `Notifications` and `Supervised worker` exercise durable mail with a fake provider. |
| `general-support-http.test.mjs` | Offline `Signed-in support HTTP`, `Guest support HTTP`, `Guest proof`, `Mail origin` and `Mail worker control` sections cover the HTTP, proof, relay, and Admin access boundaries. |
| `support-mail-migrations.test.mjs` | Registered schema and populated upgrade checks, followed by the historical General Support draft and General mail draft. Each populated rehearsal owns its private cluster. |
| `staff-workspace-services.test.mjs` | `Services`, `Provisioning`, `Runtime profile`, and `Runtime profile definitions` cover Workspace membership, operator setup, effective grants, and the offline grant comparison. |
| `staff-workspace-migration-command.test.mjs` | Rehearses the owner command against reviewed migration 0009. Checks preview, apply, refusal, and an unconfirmed commit. |
| `identity-review-services.test.mjs` | `Identity review policy` runs offline. The service section checks mounted routes, native sessions and restricted rights on the reviewed 0010 baseline with the saved draft SQL. |
| `passkey-management-profile.test.mjs` | `Passkey runtime profile` checks the generated grants. `Passkey permission operator` checks CLI arguments and transaction handling with a simulated connection. |
| `founder-provisioning.test.mjs`, `founder-loopback.test.mjs` | Restricted support-founder preview/apply, target/manifest restrictions and exact idempotent bootstrap. Isolated provisioning tests use journal stubs; the chain suite supplies actual migration coverage. |
| `disposable-case-browser.test.mjs` | Opaque owned fixture handles, actual current chain/restricted roles, exact cleanup and rejection of fabricated targets. |
| Local/synthetic browser guard tests | Exact local target/origin/native request ledger and rejection of forged cleanup/provisioning authority before connecting. |
| Neon profile/preflight/release tests | Pure grant profile plus owned-fixture TLS/schema/ACL/release behavior; not blanket remote acceptance. |

Run `pnpm test support-http mail-worker` from the repository root after installing the workspace dependencies. The section verifies signed wake admission, replay and proxy rejection, and current Admin-only access to the worker snapshot using in-memory fixtures.

To run the Staff migration and Identity review checks from `apps/web`:

```sh
pnpm exec node --test --test-concurrency=1 \
  tests/database/staff-workspace-migration-command.test.mjs \
  tests/database/identity-review-services.test.mjs
```

Both suites use disposable PostgreSQL. Staff uses the reviewed 0009 source hashes
and a copy of the matching configuration and journal. Identity review applies
its draft to the reviewed 0010 baseline.

From the repository root, use the terminal menu or pass a suite and section name.
The Case database suite needs the disposable server tools described above.

```sh
pnpm test --menu
pnpm test cases "Client writes"
pnpm test cases inbox
pnpm test identity policy
pnpm test identity services
pnpm test cases conversation-facade
pnpm test cases staff-route
pnpm test cases account-route
pnpm test cases http
pnpm test support-http guest-proof
pnpm test passkey-permissions profile
pnpm test passkey-permissions operator
pnpm test support-http mail-origin
pnpm test support-db signed-in
pnpm test support-db guest-schema
pnpm test support-db notifications
pnpm test support-migrations registered-schema
pnpm test support-migrations registered-upgrade
pnpm test support-migrations historical-support
pnpm test support-migrations historical-mail
```

The two passkey permission sections run with the installed workspace dependencies
and check the expected grant changes, preview, rollback and uncertain commit handling.

The mail-origin and registered-schema sections run offline from source.
Support database sections need the disposable PostgreSQL tools. The delivery,
notifications and worker sections also need the compiled Mail and worker packages.
Each section owns its fixture and closes it after its checks.

The registered-upgrade and historical sections require PostgreSQL 18 for the
combined rehearsal. Build the existing Mail package before running
`historical-mail` or all Support migration sections. Expect the saved
chain, the isolated historical rollback checks and the separate queue
installation to preserve synthetic records and leave the registered files intact.

Run `pnpm test cases` for all eight Case sections. The seven native sections
start and close their own fixtures. `cases http` needs only the workspace
dependencies. From `apps/web`, Node also accepts plain section names:

```sh
pnpm exec node --test --test-name-pattern='Client writes' tests/database/tax-filing-case-services.test.mjs
pnpm exec node --test --test-name-pattern='Guest service' tests/database/general-support-services.test.mjs
pnpm exec node --test --test-name-pattern='Provisioning' tests/database/staff-workspace-services.test.mjs
```

Omit the name filter to run every check in that suite. Select
`Runtime profile definitions` in the Staff suite for the offline grant comparison.

Run the consolidated Case, General Support and Staff suites serially with the
existing server tools and compiled mail and worker packages:

```sh
pnpm exec node --test --test-concurrency=1 \
  tests/database/tax-filing-case-services.test.mjs \
  tests/database/general-support-services.test.mjs \
  tests/database/staff-workspace-services.test.mjs
```

`fixture.mjs` owns cluster lifecycle and schema generation. `runtime.mjs` compiles
trusted source, supplies fixture database/Auth entries and observes SQL/backend IDs
without retaining bound credentials. Other native hooks, rate limiting and Next
request lifecycle are outside some deterministic case suites; read their actual
construction. Independent connections and observed `pg_blocking_pids` establish
lock waits. A mock queue or recording adapter cannot prove those races.

The six application tables implement the case-conversation slice, not preparation
assignment or general tickets. Auth session/factor/current access, staff eligibility,
client membership and exact support grants remain separate checks. Staff suspension
and membership administration may use fixture writers rather than implemented admin
services. Their test existence does not create those product capabilities.

## Operator commands are separate

[Migration history](../../migrations/README.md) owns immutable SQL/snapshots/journal
and release compatibility. These runbooks explain effects and credentials:

- [Founder provisioner](../../scripts/provision-founders.md): existing verified
  accounts, preview first; support handling/management only.
- [Read-only Neon preflight](../../scripts/preflight-neon-founders.md): offline plan
  validation by default; explicit connection checks reviewed schema/history/ACLs.
- [Initial development release](../../scripts/apply-neon-development.md): one-time
  empty-target setup, already recorded; not a general upgrade/retry command.
- [Staff Workspace migration 0009](../../scripts/migrate-staff-workspace.mjs):
  owner command for the reviewed 0009 source. The CLI checks the
  [approved hashes](../../scripts/staff-workspace-0009-review.json) before
  connecting and refuses a later journal. No arguments or `--help` shows usage.
- [Runtime profile](../../scripts/neon-runtime-profile.md): pure data/SQL renderer,
  not a permission application or SQL DENY mechanism.
- [Legacy local case preparation](../../scripts/prepare-local-tax-filing-cases.md):
  exact owner-local 0007 target/receipt, not approval for current data.

The retired old local browser launcher/fixture is not a maintained command. Its
service/controller/migration tests are retained. Do not broaden a strict target
validator simply because its old acceptance snapshot no longer fits current work.

## Explicit remote development acceptance

[neon-development-flow.md](neon-development-flow.md) owns the opt-in driver. No
arguments/help does not connect. `--run-synthetic` with reviewed absolute private
inputs is a real write to a specifically pinned existing development target, with
empty-baseline, role/schema/ACL/TLS and exclusive cooperating-lease checks. It is
not part of default local unit tests and must not touch persistent manual demo data.
Application-adapter mode verifies the original configured pg/Drizzle singleton;
injected-fixture mode has a distinct limit. Both capture mail and require exact
owned cleanup. Neither creates real founder permissions or changes app env files.

The [connected browser guide](../browser/README.md#connected-native-auth-and-cases) covers actual forms
and native cookies through its separate disposable/explicit Neon modes. Software
WebAuthn is not a hardware-device ceremony; a withheld receipt is not a real network
failure. Live mail, source rollout, recovery/load/whole-host memory and tax/legal
acceptance remain separate.

## Results and upkeep

Record actual source/migration hashes, selected roles, fixture mode, observed waits,
failures and cleanup, not only totals. Current reports are generated output; preserve
useful accepted results before overwriting. Historical counts and original filenames
remain in the dated handoff/[guide baseline](../../../../docs/output/source-organization-2026-11-08/current-guides.before.tar.gz).
No old suite is redundant merely because later files have similar names. Keep schema,
actual chain, populated upgrade, client/server transport, authorization and cleanup
assertions separate or explicitly preserved during consolidation. Application CI's
lint/types/container smoke is not a run of every suite in this directory.

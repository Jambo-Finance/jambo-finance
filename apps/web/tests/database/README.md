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

| Suite/family | Distinct purpose |
|---|---|
| `tax-filing-case-schema.test.mjs` | Current generated schema constraints and integrity; not proof that migrations reproduce that schema. |
| `migration-chain.test.mjs` | Saved ordered SQL/journal, current snapshot agreement, restricted migrator/runtime/operator roles and actual case flow; no existing DB. |
| `tax-filing-case-migrations.test.mjs` | Populated 0004→0005→0006 rename/data/physical identity/grant preservation and atomic rollback/retry. |
| `tax-filing-case-{client,support,inbox,team}.test.mjs` | Current membership/grant generations, creation/replies, scoped lists/roster, exact retry and revocation races. |
| `case-conversation-operations.test.mjs` | Conversation facade/policy projection and service behavior. |
| `case-api-integration.test.mjs` | Actual case POST entries/dispatcher/validator/services under a restricted disposable role with native cookies and fixture-written assurance; not live Nginx/device acceptance. |
| `founder-provisioning.test.mjs`, `founder-loopback.test.mjs` | Restricted support-founder preview/apply, target/manifest restrictions and exact idempotent bootstrap. Isolated provisioning tests use journal stubs; the chain suite supplies actual migration coverage. |
| `disposable-case-browser.test.mjs` | Opaque owned fixture handles, actual current chain/restricted roles, exact cleanup and rejection of fabricated targets. |
| Local/synthetic browser guard tests | Exact local target/origin/native request ledger and rejection of forged cleanup/provisioning authority before connecting. |
| Neon profile/preflight/release tests | Pure grant profile plus owned-fixture TLS/schema/ACL/release behavior; not blanket remote acceptance. |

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

The [connected browser guide](../browser/connected-auth-case.md) covers actual forms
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

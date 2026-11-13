# Authentication checks

These maintained checks cover different layers; none alone certifies deployed
Auth, native devices, live mail, complete recovery or tax readiness. Historical
counts/results are preserved in the dated handoff and the
[guide baseline](../../../../docs/output/source-organization-2026-11-08/current-guides.before.tar.gz).
Use current filenames below; old receipt hashes/paths are intentionally unchanged.

## Main runner

From the repository root:

```sh
pnpm --filter @jambo-finance/web test:auth
pnpm --filter @jambo-finance/web test:auth --menu
pnpm --filter @jambo-finance/web test:auth logout
pnpm --filter @jambo-finance/web test:auth onboarding
pnpm --filter @jambo-finance/web test:auth policy
pnpm --filter @jambo-finance/web test:auth password-reset
pnpm --filter @jambo-finance/web test:auth email-otp
pnpm --filter @jambo-finance/web test:auth account
```

Selections are `verification`, `cancellation`, `challenges`, `versions`, `session`,
`recovery-codes`, `logout`, `passkeys`, `password-reset`, `email-otp`, `account`, `onboarding`, `policy`, or default `all`.
The historical `onboarding` selection name remains a script compatibility string;
its source now uses authentication/account-setup terminology.
The menu lists the same selections in an interactive terminal. Press Enter at
the prompt to cancel. Opening or cancelling it does not start PostgreSQL.

The runner requires existing PostgreSQL server tools even for its combined
selection setup. It checks `pg_config`, then conventional installations;
`AUTH_TEST_POSTGRES_BIN` may select an existing tools directory. It installs nothing.
Each native suite uses a new private Unix-socket cluster with no TCP listener and
an allowlisted environment, not app database URLs/private settings/cloud credentials.
Identity is verified before schema/data work. Current saved migrations run only in
the owned fixture. Shutdown is confirmed before its data is removed; failure retains
the fixture for investigation. Child timeouts still trigger cleanup attempts.

Generated bundles disappear with fixtures. Latest source-hashed results and cleanup
receipts go to ignored `test-results/authentication/`; preserve useful accepted
results before overwriting/clearing them. Reports are evidence for their exact source,
not a certificate for later renamed/changed files.

## What the layers establish

| Layer | Source/check boundary | Limits |
|---|---|---|
| Native library + PostgreSQL | Actual Better Auth handlers, Drizzle adapter and application transaction/hooks; exact recovery batches, version races, challenge cancellation, session lineage and confirmed logout | Fixture lifecycle/transport substitutions; most deterministic endpoint suites disable rate limiting. Read each selection's actual role/pool configuration. |
| Account setup | `account-setup-state`, authentication-client/store and account-setup server tests | UI progression is not server authorization; status fixtures are not device ceremonies. |
| Request/route admission | Configured localhost/ngrok/HTTPS ingress, explicit method/path, canonical URL preservation and rejection before private runtime imports | Offline requests/module substitutions are not live Next/Nginx/Cloudflare acceptance. |
| Session policy | Current factor/generation, group deadlines/locks, recovery restrictions and post-wait rechecks on a real owned DB fixture | Not full client/staff dashboard integration, physical-device or all future resource consumers. |
| ZeptoMail sender | Synthetic provider requests verify From, omission of Reply-To on verification links, OTPs and reset emails, disabled tracking, and provider acceptance/error handling | No network or real credentials. Run `node --test apps/web/tests/authentication/email-sender.test.mjs` from the repository root after dependency installation. |
| Password reset | Native reset links/single-use/password hashing, all-session and old-challenge revocation, retained factors, stale sign-in snapshots, both lock orders and SQL rollback; offline email/UI/route/limiter checks join onboarding | Captured email is not live delivery. Browser response fixtures do not change credentials; the native PostgreSQL selection does. |
| Signup email OTP | Native issue/hash/consume, committed wrong-attempt accounting, duplicate/signup/resend/verification contention, user-before-expired-cleanup locking, partial signup receipts and enabled database quotas under a restricted runtime login | Captured codes are not inbox delivery. Named races and separate quota cases do not establish load or physical-device/autofill acceptance. |
| Own account and credential addition | Safe own-account projection, server-selected founder/Admin30, Staff5 or client15 idle timing, revocation/lock checks and five-minute full-sign-in requirement around native passkey enrollment | Disposable restricted runtime only; controlled current eligibility selects timing, never admission. Software credentials and in-process HTTP do not establish physical-device or final client-page acceptance. |

Settings enrollment adds an exact displayed user/session assertion at native
options and verification. The `Passkey enrollment native transport` section of
`tests/browser/account.test.mjs` runs the installed client/plugin
and SimpleWebAuthn conversion with substituted HTTP/OS boundaries,
proving both requests carry operation-scoped headers. Native `account` cases test
cross-account and same-user replacement-session rejection, unchanged stored state
and no staged cookies. Existing headerless native/onboarding clients stay covered
by the separate passkey regression selection. These checks do not prove a physical
device ceremony or final deployed/browser acceptance.

Actual lock races use independent PostgreSQL backends and observed blockers rather
than choosing winners with a sleep. SQL-error cases verify rollback/withheld receipts;
a lost response is not automatically a failed commit. Native cookie jar tests are
not physical-browser transport tests. Caller-transaction session rechecks and case
permission tests complement these suites; they do not replace each other.

## Offline route and client checks

These direct Node commands can run without a PostgreSQL server/private settings:

```sh
pnpm --filter @jambo-finance/web exec node --test tests/authentication/session-policy-routes.test.mjs tests/authentication/authentication-access.test.mjs tests/authentication/authentication-routes.test.mjs tests/authentication/authentication-redirects.test.mjs
pnpm --filter @jambo-finance/web exec node --test tests/browser/staff-session-request.test.mjs tests/browser/staff-session-http.test.mjs tests/browser/staff-session-controller.test.mjs
```

From `apps/web`, run a section by name:

```sh
pnpm exec node --test --test-name-pattern='Resource admission' tests/authentication/authentication-access.test.mjs
pnpm exec node --test --test-name-pattern='Legacy setup redirect' tests/authentication/authentication-continuation.test.mjs
pnpm exec node --test --test-name-pattern='Logout' tests/browser/staff.test.mjs
```

Omit the name filter to run its whole suite. `test:auth onboarding`
also runs these checks.

The session-control wiring executes real route entries/dispatcher/facade with
explicit eligibility/database replacements. Exact body/method/Origin/Fetch Metadata
checks prove transport selection; they do not grant an identity or case permission.

Separate offline contract helpers retain recording-adapter/SQL coverage:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/session-reference-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/group-logout-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/passkey-options-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/passkey-credentials-offline.mjs
```

These compile actual modules using existing tooling, block external network and do
not prove real PostgreSQL contention/rollback. Keep useful assertions distinct from
real database suites. Do not mistake a test loader's substitutions for production
connection selection. Test infrastructure has no product import path.

## Built-server configuration profiles

After a coordinated production build:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/authentication-production.mjs
```

The runner checks configured enabled and unconfigured/denied pages/API methods,
locale-aware registration links and exact social artwork. It uses an owned brief
loopback host and fixed test inputs without successful native signup or live mail.
Inspect its actual selected modes/options before execution. Runtime production mode
alone no longer closes Auth. This is not Docker/VPS/ingress acceptance or evidence
that a real DB/mail configuration is ready. The separate error-page runner tests
native recovery and metadata limits.

## Browser, local and Neon boundaries

The current [connected browser guide](../browser/README.md#connected-native-auth-and-cases) distinguishes
owned disposable clusters from the explicit existing-development-Neon mode. Both
capture mail for planned synthetic actors; the real app sender is not replaced.
Never run empty-baseline synthetic tooling against retained manual demo accounts.
The normal application uses its configured origin/database/SES settings; a name
ending in founder/staff creates no authority.

Older owner-local smoke and 0003/0007 cutover receipts remain historical. Their
excluded helpers and pinned schema/empty-target prerequisites must be reviewed before
reuse; do not weaken them to accommodate newer schema/data. The exact cleanup scope,
factor/case references and unchanged-source checks matter more than old case totals.
[Database guides](../database/README.md) own migration/grant/operator checks.

## Maintenance

Preserve immutable migrations and named credential uniqueness constraints after
library schema generation. Keep timezone-aware Auth timestamps and independent
session/factor bindings. Version upgrades require reviewing the maintained library
and these integration seams; a source-only rename is not a new library version.

Do not delete old failure/race tests because a later happy path passes. Consolidate
repeated fixture loading only when each denial, race ordering and cleanup assertion
survives. CI currently runs lint/types/container smoke, not all suites here; report
which exact selections actually ran and their source/build limits.

When dependencies are already installed, the same runner can be invoked directly
from the repository root with the project-managed Node binary:

```sh
node_modules/.bin/node apps/web/tests/authentication/run.mjs password-reset
```

This avoids package-manager synchronization during a test-only check. It does not
install missing dependencies. Keep the package/lockfile owner involved if an
existing install needs repair; do not fetch packages as a hidden test prerequisite.

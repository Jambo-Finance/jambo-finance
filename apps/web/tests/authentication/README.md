# Authentication database checks

Session-reference creation, group logout and passkey policy have offline contract checks:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/session-reference-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/group-logout-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/passkey-options-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/passkey-credentials-offline.mjs
```

These build the actual Auth modules with the existing tooling. Session-reference
checks use a recording client for Drizzle SQL/transactions; passkey options use
the installed HTTP/direct dispatcher with synthetic in-memory data, and credential
checks use recording adapters. They do not open a database, apply migrations, load
private settings or prove actual
PostgreSQL rollback, contention or browser-cookie behavior. Migration0003 was
separately applied and verified in the owner's local development database on
November7; that does not change these tests' isolation. The database suites below
apply saved SQL only inside their new disposable clusters.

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

The default runs the native database suites plus connected-onboarding and current
resource-policy checks. Select one with `verification`, `cancellation`, `challenges`,
`versions`, `session`, `recovery-codes`, `logout`, `passkeys`, `onboarding` or `policy`.

Requires existing PostgreSQL server tools. The runner checks `pg_config`, then
conventional PostgreSQL 17 locations. `AUTH_TEST_POSTGRES_BIN` can point to another
installed tools directory. Nothing is installed by these tests.

Each suite gets a fresh private PostgreSQL cluster with a Unix socket and no TCP
listener. Application database URLs, private environment files and cloud
credentials are never loaded. The runtime verifies the actual cluster directory,
socket, role and database before applying the saved migrations present at execution
time, including later application migrations. Each report lists the exact files.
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

The earlier November7 endpoint baseline passed188 cases across eight suites, including40 logout
cases with10 independently observed lock waits and5 real SQL-error cases. Passing
denial/failure cases can print expected native `SERVER_ERROR` messages; the assertions
check the required rejection and unchanged/rolled-back state.

Explicit fixture-only factor invalidation is not a product recovery workflow. A synthetic
provider callback tests native logout redirect handling without configuring a
provider or making a network request.

That native endpoint set alone does not establish browser/device acceptance, enabled
rate limiting, live mail, idle/recovery resource restrictions, current-factor action assurance, complete
authenticator replacement, untested rotation paths or all-device logout. Seven
selections run as their cluster owner; the passkey selection runs native handlers
as a separate restricted runtime login. Fixtures apply SQL directly; they do not certify
production runtime grants or the Drizzle migration journal. The separate case-chain
rehearsal owns those tested role/journal contracts. Delayed cookie delivery is an
in-process response-order test, not an actual browser or transport-failure test. Auth
routes remain closed. Case-service/schema tests are owned separately in
`tests/database/`.

## Separate owner-local runtime smoke

The November7 local smoke runs the saved Auth server and database module through
the actual `jambo_web_local` login, with database rate limiting enabled. Its guarded
owner-local runner and source-hashed receipts are excluded from Git and Docker;
they are not distributed by this checkout or invoked by `test:auth`.

The captured owner-selected rerun followed the November 7 local 0004–0007 cutover.
Its preflight requires the reviewed 0007 receipt, all eight journal entries and the
exact 14-table catalog, owners and grants. It hashes 48 migration, schema, Auth,
configuration, package and email-catalog inputs before/after execution, checking
the cutover hashes where recorded. The earlier 0003 smoke and the cutover's 13
rollback-only SQL probes remain separate dated evidence.

The smoke requires the exact local target, eight empty Auth tables, six empty
case tables, reviewed reference privileges and no other database consumers. It uses
synthetic accounts with an ephemeral Auth secret/origin. Native signup, email
verification, TOTP enrollment/challenges, exact-batch acknowledgement/regeneration,
recovery-code sign-in/reuse rejection, pending cancellation, group logout/retry and
an intentional429 execute through the installed handlers. The bilingual email
callback runs; only its underlying SES transport is captured. The server-only
marker and Next background scheduler are isolated for Node execution.

Handlers commit normally. A separate read-only inspector records the six case
tables' counts/digests; at that captured run the runtime login had no case SELECT
privileges. The later separately authorized local case milestone installed its
reviewed narrow grants. The old smoke preflight must be reviewed against that new
permission profile before another local run; never weaken or bypass its checks.
Cleanup locks the exact fixture users, rechecks those case digests and checks all
ten case-to-user foreign-key columns. Any case change or reference to a fixture
user aborts cleanup before user deletion. It never deletes case rows or grants
case access. Exact recorded users are then deleted with their cascading Auth
records; only tracked verification row IDs and fixture rate-limit keys are
separately removed. Cleanup confirms all 14 tables empty again, unchanged
schema/grants/history and unchanged application/helper sources. A failed cleanup
retains its private manifest for investigation. No migration, grant change, real
email or public route is part of this smoke.

The captured foundation run passed 16/16 checks. The combined passkey run passed
42/42 checks, including the same 16 foundation checks: these are 42 distinct checks,
not 58. Foundation cleanup removes two synthetic users, two owned verification rows
and 28 rate-limit rows; combined cleanup removes two users, seven verification rows
and 89 rate-limit rows. Both receipts confirm zero remaining Auth/case rows and
preserved schema, grants and migration history. The current owner-local checkpoint
is `docs/output/authentication-email-readiness/onboarding-ui/native-qa-checkpoint.json`;
its archived source and exact cleanup receipts remain owner-local evidence.

This is actual runtime-role/database acceptance for the tested paths, not a
browser, Next request-lifecycle, passkey-device, live-mail, proxy-header, concurrency
or load result. The earlier172-case disposable run remains separate dated evidence.

### Owner-local software passkey checks

The same guarded runner has a passkey mode that reuses the 16-flow foundation and
adds 26 native passkey checks. A test-only P-256 authenticator builds COSE/CBOR
registration packets and signs assertions; the installed library performs actual
verification. No passkey rows are seeded directly in SQL. Opaque passkey challenge
cookies are verified in memory, and their exact database row IDs are tracked for
cleanup, including anonymous sign-in challenges. Private keys and cookie values
are not written into reports.

The earlier pre-correction November 7 run completed 41 checks: 39 passed and two were
acceptance gaps. Native registration accepted one credential ID under two
synthetic accounts; sign-in options requested preferred user verification while
application hooks required it. That historical receipt reports
COMPLETE_WITH_FINDINGS / BLOCKED and exits nonzero; it remains evidence of the
pre-correction behavior, not current acceptance. Missing-UV responses were rejected.

The current 0007 run instead requires user verification in native sign-in options
and 409 PASSKEY_ALREADY_REGISTERED for duplicate credential IDs, for both the same
account and a different account, with unchanged ownership/state. All 42 assertions
pass and zero blocker/gap checks remain. Its receipt still reports
COMPLETE_WITH_FINDINGS / OPEN because preferred discoverability and the malformed
registration error contract below remain unresolved; 42 passing checks do not
establish complete passkey/device acceptance.

Wrong registration challenge/origin/RP-ID packets are rejected with the pinned
plugin's500 FAILED_TO_VERIFY_REGISTRATION and unchanged Auth state. This is recorded
as an error-contract finding. Registration also prefers, rather than requires,
discoverable credentials; actual signed-out discovery remains a device check.

Valid registration/sign-in, ownership checks, negative signatures/challenges/origins,
replay/counter checks, retained TOTP behavior, session evidence and logout pass,
including a backed-up zero-counter credential and UV-false registration rejection.
Exact runtime-role cleanup leaves all 14 Auth/case tables empty and preserves
schema/grants/history. The original 16-flow mode also passes again after the shared
runner changes. No application, schema, package or provider correction is part of
this tests-only rerun. Actual PIN/biometric prompts, discovery/sync, security keys,
older-device fallback and HTTPS browser/device
acceptance remain untested.

## Passkey corrections and migration0007

The saved application now normalizes native authentication options to required
user verification while preserving native fields/cookies and server-side UV
enforcement. Passkey creates translate only23505 for the named credential constraint
to409 PASSKEY_ALREADY_REGISTERED before native driver logging. Other create failures
are sanitized; this wrapper does not claim to sanitize every passkey operation.

Migration0007_passkey_credential_uniqueness adds global uniqueness on credential_id
and removes its redundant ordinary index. The later November7 guarded local cutover
applied0004–0007 in order after a successful private-backup restore rehearsal.
The named constraint is now installed in the existing local development database.
Never bypass migration history or delete/merge
existing duplicate credentials automatically. Current local runtime passkey tests
stop before writes if the constraint is absent; their history/table/source guards
now require the reviewed 0007 cutover receipt and 14-table target described above.
Existing seven-table Auth CRUD and reference SELECT/INSERT-only grants were
unchanged at cutover. The six case tables had no web-role privileges and no
founder/staff provisioning occurred in that cutover; the later local case milestone
owns its separately authorized grants and synthetic provisioning/cleanup evidence.
Future Better Auth schema regeneration must preserve the project's named unique
constraint alongside the existing timezone-aware timestamp choices; the pinned
upstream generator still emits the old non-unique credential index. Generate the
SQL migration from the reviewed Drizzle schema rather than replacing that schema
with an unreviewed upstream regeneration.

```sh
pnpm --filter @jambo-finance/web test:auth passkeys
pnpm --filter @jambo-finance/web exec node --test tests/authentication/passkey-migration.test.mjs
```

The16 native passkey cases use a new private cluster and restricted runtime login:
required options over HTTP/direct APIs, UV-false registration/authentication denial,
valid native ceremonies/proof, sequential duplicates and four observed independent
backend waits for HTTP/direct same-account/cross-account registration races. The
first caller wins these races; both winner orders/all concurrency are not claimed.
No public route, live email or existing database is used. Rate limiting is disabled
for deterministic regression cases, so earlier enabled-limit local smoke evidence
and the current 0007 enabled-limit rerun remain separate.

The migration test uses the real Drizzle journal: duplicate fixtures make0007 fail
with23505, restoring the dropped index and preserving both owners/keys/history.
Only an explicit fixture duplicate is then removed, and application/no-op rerun
and global constraint enforcement are verified. The related migration-chain tests
retain separate0004–0006 historical preservation checks before0007's intended change.

The18 options-dispatch and14 adapter-boundary offline checks cover header/error
contracts, malformed success rejection, ordinary/transactional creates and bounded
cause sanitization. Neither these nor PostgreSQL successes establish physical
PIN/biometrics, discoverability, real sync, browser/proxy or deployment acceptance.
The earlier native500 malformed-registration error contract and preferred
discoverability are not changed by this correction.

## Separate onboarding frontend-state checks

```sh
pnpm --filter @jambo-finance/web exec node --test tests/authentication/onboarding-state.test.mjs
```

These 20 checks compile the saved pure frontend progression module in memory and
cover step ordering, optional passkey choice, exact opaque recovery-batch IDs,
regeneration/reset behavior and registration validation. They load no private
settings and perform no account, database or network operation. They are separate
from the owner-local native smoke and also run in `test:auth onboarding`.

The retained progression model and synthetic preview provider create no account,
send no email and add no device passkey. Normal application Auth routes now use
the native provider when explicitly enabled for local development. Passing these
pure-model checks does not establish that HTTP integration, server authorization
or browser/device behavior. Production Auth remains closed; protected-resource,
staff idle/recovery and real-device acceptance have separate checks.

## Connected onboarding checks

```sh
pnpm --filter @jambo-finance/web test:auth onboarding
```

This selection runs progression, maintained-client seam, transient-store and
18 server-boundary cases (Node counts19 including the parent). The server tests use a disposable restricted-role PostgreSQL fixture,
native signed session cookies and four observed independent lock waits. They cover
coherent snapshots, revocation after initial resolution, expiry during/after reads,
exact-batch acknowledgement, bounded HTTP input and safe DTOs. Their status-only
factor/passkey rows do not establish TOTP/WebAuthn ceremonies or browser transport.

The 44 store cases cover code/version pairing through expected enrollment rotation,
unexpected session/account changes, pending QR replacement, reload and lost
responses, stale/out-of-order reads, cancelled passkey outcomes and logout retries.
They also check that anonymous verification/challenge entry URLs and mount-cleanup
replay retain only form intent, with no session or secret supplied by the URL.
An unverified-email sign-in restores the existing explicit resend form without
automatic mail or a fabricated session, while reauthentication stays concealed.
Client tests cover maintained dispatch, device-trust refusal, safe errors and
per-operation Retry-After observation. These layers complement native endpoint
suites and actual browser checks; neither replaces the other's evidence.

The selection also includes local-admission, route-loading, redirect and email
sender checks. They execute saved configuration and route modules with explicit
environments, proving production rejection even when local opt-in is true and
checking that denied requests never load the Auth runtime. Redirect checks use
the installed Next matcher and URL classes to preserve absolute destinations
without the Proxy normalization loop. HTTP mode retains the two loopback aliases;
HTTPS mode redirects all eight EN/SW Auth paths from localhost, loopback aliases
and already-listed private LAN IPv4 hosts using the upstream port. They preserve
queries and exclude the canonical host, wrong ports, other public/private hosts
and every API. These matcher tests do not start a listener or tunnel and do not
establish tablet, Secure-cookie or physical passkey acceptance.
The sender's SDK double checks separate From/Reply-To/feedback destinations,
disabled engagement tracking and confirmed delivery requests/retries. None of
these checks loads private settings, contacts AWS or sends email.

The application's eight Auth routes now mount the native provider only under
explicit local-development admission. Local handlers dispatch the selected native
Auth/setup operations; production still returns404. The normal local application
uses its configured SES sender and contains no fixture or email-capture controls.
The isolated case host retains separate browser transport, captured mail and its
synthetic account lifecycle/cleanup. Its verification controls are test-only and
do not establish ownership of a real mailbox.

After the standard production build, verify the closed application boundary:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/onboarding-production.mjs
```

This launches the ordinary standalone build briefly on localhost with the public
local opt-in flag deliberately true, but no database/Auth/AWS credentials. It
checks37 page/API/health route/method pairs, both locales' disabled homepage
registration actions and six exact static PNG deliveries, records the build ID,
then confirms server shutdown. It does not
send real signup input, access a database or replace native browser acceptance.

## Current resource session policy

```sh
pnpm --filter @jambo-finance/web test:auth policy
```

This disposable PostgreSQL selection executes the saved current-session and
resource-policy helpers with native signed cookies and a restricted runtime login.
It seeds explicitly synthetic factor/generation/group tuples to isolate policy
decisions; it does not claim that those seeded rows prove a real TOTP, passkey or
unlock ceremony. Native endpoint suites cover successful-factor binding separately.

The cases distinguish staff five-minute idle/four-minute warning from client
fifteen-minute idle/fourteen-minute warning, fixed eight-hour sign-in lifetime,
current authenticator or exact owned passkey proof, restricted recovery sessions,
explicit Lock now and founder-original-export five-minute factor freshness.
Ordinary resource access does not acquire that export-only freshness requirement.
Status reads never count as activity; explicit activity requires the current
group/revision and cannot revive a locked or expired group. A separately established
strong group leaves the prior group locked; no in-place TOTP unlock is simulated.

Race cases observe independent backend blocking through `pg_blocking_pids`, then
check clocks and authorization after user/domain lock waits. Both lock-versus-write
orders and native revocation are exercised. The fixture asserts caller-connection
user→session ordering and no native cleanup beneath held locks. Its JSON receipt
records source hashes, actual cases/waits and confirmed fixture shutdown/removal.
No application settings, existing database, public route, Neon or mail transport
is used. Staff transport/eligibility and connected browser UI have separate tests.

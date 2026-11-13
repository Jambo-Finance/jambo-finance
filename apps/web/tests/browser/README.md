# Browser and transport reviews

This directory contains reusable browser fixtures/manual launchers and Node tests
for client controllers/HTTP transports. A filename here does not mean a test drives
a real browser. [Database checks](../database/README.md) and
[Auth checks](../authentication/README.md) retain their separate service coverage.

## In-memory case conversation preview

From `apps/web` with installed dependencies:

```sh
pnpm exec node tests/browser/case-conversation-preview.mjs
```

Optional `--port NUMBER` selects the loopback port. `workspace-host.mjs` creates a
temporary Next app outside the repository, reuses installed dependencies and the
saved feature components, and supplies synthetic operations. The temporary app
owns its aliases/font/PostCSS source declarations; product config is not rewritten.
Its child receives a small environment allowlist, not app/database/AWS credentials.
Ctrl-C/TERM stops the owned host and removes its temporary files.

Developer account/access/theme/locale controls are outside product UI. They do not
authenticate real people or prove database permissions, email delivery, tax-document
safety, deployed browser policy, visual selection or native Swahili approval.

## Connected native Auth and cases

The [connected launcher](connected-auth-case.mjs) mounts the saved Auth forms
and calls Better Auth, session policy and tax filing case services. Its account
menu supplies synthetic inputs and tracks requests. The browser's native
sign-in cookie selects the identity. The launcher captures mail locally.

### Disposable flow

From `apps/web`, with installed dependencies and the
[PostgreSQL server tools](../database/README.md#disposable-source-and-migration-checks):

```sh
pnpm exec node tests/browser/connected-auth-case.mjs --disposable
```

Use this mode for current connected tests. It creates a private PostgreSQL
cluster with a Unix socket and separate migration, runtime and founder operator
roles. It applies the registered migrations and checks that the current schema
matches the latest snapshot. Resolve any mismatch before testing. The runtime
accepts only its own database handle. The Workspace membership read used by
session policy grants no Workspace admission or write rights.

Open the printed `http://localhost:<port>` URL and keep that origin for cookies.
The launcher prints the path to a private `browser-inputs.json` file with mode
`0600`. It contains the synthetic password, verification codes and TOTP URIs.
Keep those values out of screenshots, logs and commits.

### Restricted Neon development flow

This mode writes synthetic records to the reviewed development database. Use it
only with separate authorization, the pinned plan, an empty reviewed baseline,
and other application writers stopped for the duration:

```sh
pnpm exec node tests/browser/connected-auth-case.mjs --neon-development \
  --plan /ABSOLUTE/REPOSITORY/docs/output/neon-pg18-rehearsal-2026-11-07/proposed-neon-plan.json \
  --secrets /ABSOLUTE/REPOSITORY/.env.neon-development-roles.json
```

The launcher uses the application's configured pg/Drizzle adapter. The reviewed
endpoint, database, role, TLS, schema, migration history and grants must match.
It requires an empty fifteen-table baseline and an exclusive lease before any
writes. Only the four planned synthetic actors can be prepared. Mail stays in
the capture transport. Live signup and delivery require separate provider checks.

Shutdown drains active operations and closes the runtime before cleaning up
recorded IDs. Ambiguous receipts are rediscovered using exact planned addresses
or the case creation UUID. Cleanup checks foreign references, refuses unowned
rows and verifies the empty baseline and unchanged preflight before releasing
the lease. Keep other writers stopped until cleanup finishes. Retain the private
manifest if cleanup fails.

### Held owner-local mode

With `--preview` or no arguments, the launcher reads metadata from the existing
owner-local database. The [local operator guide](../../scripts/prepare-local-tax-filing-cases.md)
pins the older 0007 history, schema and grants. Use `--disposable` for current
browser tests. The held `--apply` path needs a reviewed current migration and
runtime role before reuse. The older `tax-filing-case-local` launcher is retired.

### Browser walkthrough

1. Select each planned founder, client and staff account. Enter the synthetic
   name, address and private password in the real signup form.
2. Enter the captured code from the private inputs file into the verification
   form. The fixture button submits the same code without exercising the input.
   Confirm verification returns `status: true` and `token: null`, then sign in.
3. Enroll TOTP, verify a current code and acknowledge the exact recovery batch.
   Skip optional passkey enrollment for this walkthrough. Use native sign-out
   and sign-in to change identities.
4. Once all four accounts are ready, sign in as the first founder to prepare the
   synthetic founder pair and support-only staff. The client's own session
   creates the tax filing case.
5. Assign the ordinary staff member as primary support with the founder picker.
   Sign in as that staff member, confirm access and send a reply.
6. Check the idle warning, Keep working, expiry and full sign-in to resume.
   Use Lock now, check concealment and test a second tab and the absolute
   deadline. The fixture can withhold a lock response to exercise reconciliation.
   A withheld response leaves the outcome uncertain until it is checked.

The disposable deadline controls age only the current synthetic sign-in policy
row through fixed server-side transitions. The test-only client adapter projects
out internal roster fields and uses the client's current membership. It
conceals on hidden views and binds a retry to the same principal, body, key and
membership revision.

### Session and cleanup boundaries

See the [Auth session contract](../../src/server/authentication/README.md#current-session-facts-versus-resource-access)
and [Case service guide](../../src/server/tax-filing-cases/README.md) for factor,
resource and transaction checks. Idle limits are 30 minutes for founders and
Admins, five for ordinary staff, and 15 for clients. Each warns in the final minute.
The absolute limit is eight hours. Polling, status reads and autosave do not
renew activity. A timing profile grants no case or export authority.

The private Next host checks loopback Host and Origin, methods, body sizes and
its server-only capability. The child gets no database password or Auth secret.
The runtime checks source hashes and captures mail only for planned synthetic
recipients. The [disposable database](disposable-case-database.mjs),
[browser flow](disposable-browser-flow.mjs), [runtime](local-auth-runtime.mjs)
and [host](workspace-host.mjs) own their separate checks.

Stop the launcher with Ctrl-C or terminate its printed PID. The disposable mode
drains requests, stops and removes its cluster, and removes the temporary app
and private inputs. Safe counts and cleanup status go under
`.local/connected-auth-case-*`. If cleanup fails, inspect that private scope.
Keep cleanup confined to the owned target and recorded IDs.

### Dated browser results

- **November 7, 2026.** The disposable run covered four account setups,
  assignment, a reply, idle warning and expiry, lock reconciliation, the
  absolute limit and two-tab concealment. The desktop run used a 1280px
  viewport. The narrow viewport override did not take effect. See the
  [execution board](../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
  and the [earlier 0007 checkpoint](../../../../docs/output/connected-auth-case-flow-2026-11-07/checkpoint.md).
- **November 8, 2026.** The explicit Neon run covered the four synthetic
  account setups, captured verification mail, client case creation, founder
  assignment and staff reply with exact retry. A fresh client session saw each
  message once. Cleanup restored the empty baseline. See the
  [Neon checkpoint](../../../../docs/output/neon-browser-flow-2026-11-08/checkpoint.md).

These results describe the tested snapshots. Physical-device passkeys, live
mail, language and accessibility acceptance, tax document custody and signing
remain separate checks.

## Focused automated checks

Keep page checks in one suite per top-level URL family after the locale segment.
Child routes, locales, and dynamic record IDs share the same file.

| URL family | Suite | Route sections |
| --- | --- | --- |
| `/` and `/home` | `home.test.mjs` | Homepage entry |
| `/dashboard` | `dashboard.test.mjs` | Dashboard draft actions, Dashboard session recovery |
| `/account` | `account.test.mjs` | Account home, Account intake, Account case conversation |
| `/staff` | `staff.test.mjs` | Staff workspace, Staff case list, Staff case detail |
| `/support` | `support.test.mjs` | Guest support, including ticket detail |

Run `pnpm test` from the repository root for all five page suites. Use
`pnpm test --menu` to choose a suite and section in a terminal. Use
`pnpm test --help` to list selections. Run `pnpm test home entry` for
homepage button and session checks. Use `pnpm test dashboard recovery` for the
single authorized read, concealment and lock checks, or `pnpm test dashboard drafts`
for draft retries and navigation checks. These checks use synthetic responses and
require no database setup.

From `apps/web`, choose a file and pass a section name as plain text. Omit the
name filter to run the whole file.

```sh
pnpm exec node --test tests/browser/account.test.mjs
pnpm exec node --test --test-name-pattern='Account intake' tests/browser/account.test.mjs
pnpm exec node --test --test-name-pattern='Staff case detail' tests/browser/staff.test.mjs
pnpm exec node --test --test-name-pattern='Passkey enrollment' tests/browser/account.test.mjs
pnpm exec node --test --test-name-pattern='Guest HTTP client' tests/browser/support.test.mjs
pnpm exec node --test --test-name-pattern='Route entries' tests/browser/case-conversation-handler.test.mjs
```

The shared `general-support-controller.test.mjs` suite exercises the signed-in
controller and HTTP client used by both Account and Staff. General Support's
rendered browser drivers exercise the distinct Staff, Account, and guest route entries.
The shared `staff-session-{controller,http,request}.test.mjs` files cover the
session boundary used by multiple pages.
Node matches the text in test and section names. Use the names shown in the table
and confirm the selected section appears in the output.

The case controller tests stale responses, concealment, account switches, pagination
and exact retry; client tests serialization/safe errors; server handler tests
origin, bounded body and resource-policy dispatch. Staff controller/client/handler
tests cover different sides of the session-control boundary. These checks are not
substitutes for actual PostgreSQL lock/revocation races or rendered browser/device
acceptance. Their source loaders are fixture infrastructure, never application code.

The connected fixture reads codes from captured synthetic email. The code capture
assertions live in `tests/authentication/email-verification-code.test.mjs`.
`disposable-case-database.mjs`, `disposable-browser-flow.mjs`, `local-auth-runtime.mjs`
and `neon-auth-runtime.mjs` have distinct target/lifecycle ownership; do not merge
those authority checks merely to reduce file count.

Record actual viewport, language/theme, source/build and native-versus-simulated
behavior. Pure/controller tests do not establish keyboard/assistive technology,
physical passkeys, live mail, performance or production readiness. Preserve cleanup
failures and exact recovery scope; never truncate an existing application database.

### Account browser checks

From the repository root with the workspace dependencies, local reference pack,
and Chrome, Edge, or Chromium installed, select an Account browser section in
`pnpm test --menu` or run it by name.

```sh
pnpm test account browser
pnpm test account browser-keep-working
pnpm test account browser-session-retry
pnpm test account browser-password-reset
pnpm test account browser-mobile
```

The runner opens a disposable loopback app with actual Dashboard, Account and
Intake components and fictional HTTP responses. The warning check activates
Keep working and verifies the sign-in ID and revision in the renewal request.
The retry check fails one session read, holds the Profile response during Retry,
and checks when the same profile and saved passkey return. The mobile section
checks English and Swahili in both themes at 320×568 and 390×844, including page
overflow, the heading position and the 44px Lock now control. The complete
browser run also covers the wider layouts, Dashboard Resume, and direct Intake
entry and hidden-tab return. The Intake tests expect one combined access and
draft request on direct entry and return, a concealed form until admission,
and the same request ID on a deliberate retry of an unconfirmed Save. A held
Save verifies that the trusted form gesture renews activity after the receipt.

The password reset section opens the inline Account Security panel in desktop
English and tablet-width Swahili. It checks that opening and canceling stay in
Account, the verified address is fixed, and explicit submission makes one native
request with the localized reset callback. The synthetic responses cover an
acknowledged request, throttling, an unconfirmed response and a response received
after Account conceals the panel. The fixture sends no email.

Expect each run to print its own evidence directory under
`docs/output/client-account-c1-2026-11-09/browser/`. `review.json` records the
checks and source hashes. Layout runs include screenshots. The launcher closes
its browser profile and removes its temporary app when the run ends.

### Shared notifications

The locale layout mounts one shadcn Sonner host through the shared
`useToast` API. Sonner owns the notice, announcement, and swipe. The shared
countdown pauses until both pointer hover and keyboard focus have ended.

From `apps/web`, check the Toast queue and routed sign-in notice with the
installed workspace dependencies:

```sh
pnpm exec node --test tests/browser/toast.test.mjs tests/authentication/authentication-route-provider.test.mjs
```

The default lifetime is six seconds and pauses while the notice is hovered or
has keyboard focus.

## Case API and list checks

`Route entries` in `case-conversation-handler.test.mjs` exercises the saved
entries, Auth ingress validator, dispatcher and handlers across local, ngrok and
deployed profiles with identity, eligibility and database doubles. The same file's
`List` section checks bounded JSON, internal scopes and safe failures. The
client and controller sections check projected requests, DTOs, cancellation,
account switches, reentrant callbacks and bounded page replacement. These checks
use synthetic data and explicit service doubles.

The synthetic preview mounts the actual responsive `CaseConversationInbox`, list,
team dialog, picker and founder removal controls. Its founder list deliberately
pages the selected case off-page; the conversation must fresh-read and remain
available only when its own read permits it. DOM review counters expose list/read
calls and saved replies, including exact retry after a lost response. They are
fixture evidence, not production telemetry or backend authorization.

The `Inbox` section in `staff.test.mjs` executes the saved
component using controlled hooks to check restoration dependencies, render guards,
current-store navigation and lifecycle cleanup. It is not a real React scheduler or browser test. Rendered
checks use the maintained preview, while the separate real-route PostgreSQL suites
check actual permissions, transactions and revocation. Shared Staff composition
uses the same module with current admission/viewer/epoch; its shell remains owned
by Staff Workspace.

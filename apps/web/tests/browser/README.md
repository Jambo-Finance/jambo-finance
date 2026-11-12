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

Use the [connected flow guide](connected-auth-case.md). The recommended current
`--disposable` mode creates a private socket-only PostgreSQL cluster, applies the
saved migration chain with restricted roles, captures mail and uses real saved Auth
forms/services. Its account menu supplies inputs/tracking, never a login cookie.
Explicit `--neon-development` is an existing-database synthetic write with strict
reviewed target/empty-baseline/lease/cleanup prerequisites; never run it as a pure
unit test or against retained manual demo records.

The retired `tax-filing-case-local` launcher/fixture is no longer a current command.
Its older 0007 browser milestone remains dated evidence in the preserved guides;
retirement does not delete service/migration/controller assertions. The local
permission-preparation operator remains separately documented and guarded; its
presence is not approval to run it against current data.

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
`pnpm test --menu` to choose a suite. Run `pnpm test home entry` for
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

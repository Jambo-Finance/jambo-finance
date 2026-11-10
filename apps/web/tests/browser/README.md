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

From `apps/web`, these Node tests execute saved code with explicit transport doubles:

```sh
pnpm exec node --test tests/browser/case-conversation-controller.test.mjs tests/browser/case-conversation-client.test.mjs tests/browser/case-conversation-handler.test.mjs
pnpm exec node --test tests/browser/staff-session-controller.test.mjs tests/browser/staff-session-http.test.mjs tests/browser/staff-session-request.test.mjs
```

The case controller tests stale responses, concealment, account switches, pagination
and exact retry; client tests serialization/safe errors; server handler tests
origin, bounded body and resource-policy dispatch. Staff controller/client/handler
tests cover different sides of the session-control boundary. These checks are not
substitutes for actual PostgreSQL lock/revocation races or rendered browser/device
acceptance. Their source loaders are fixture infrastructure, never application code.

Keep verification-return and captured-native-mail relay tests: they protect one-use
return intent, same-origin redirects and credentials remaining out of URLs/logs.
`disposable-case-database.mjs`, `disposable-browser-flow.mjs`, `local-auth-runtime.mjs`
and `neon-auth-runtime.mjs` have distinct target/lifecycle ownership; do not merge
those authority checks merely to reduce file count.

Record actual viewport, language/theme, source/build and native-versus-simulated
behavior. Pure/controller tests do not establish keyboard/assistive technology,
physical passkeys, live mail, performance or production readiness. Preserve cleanup
failures and exact recovery scope; never truncate an existing application database.

## Case API and list checks

`case-api-routes.test.mjs` executes the saved entries, Auth ingress validator,
case dispatcher and handlers across local/ngrok/deployed profiles, with only
identity/eligibility/database-service edges doubled. `case-list-handler.test.mjs`
checks bounded JSON, explicit internal scopes and safe failures. The separate
list client/controller suites check projected requests, DTOs, cancellation,
account-switch/reentrant callbacks and bounded page replacement. These use no
real database, email or application env files.

The synthetic preview mounts the actual responsive `CaseConversationInbox`, list,
team dialog, picker and founder removal controls. Its founder list deliberately
pages the selected case off-page; the conversation must fresh-read and remain
available only when its own read permits it. DOM review counters expose list/read
calls and saved replies, including exact retry after a lost response. They are
fixture evidence, not production telemetry or backend authorization.

`case-conversation-inbox.test.mjs` executes the saved component using controlled
hooks to check restoration dependencies, render guards, current-store navigation
and lifecycle cleanup. It is not a real React scheduler or browser test. Rendered
checks use the maintained preview, while the separate real-route PostgreSQL suites
check actual permissions, transactions and revocation. Shared Staff composition
uses the same module with current admission/viewer/epoch; its shell remains owned
by Staff Workspace.

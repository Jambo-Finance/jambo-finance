# Browser and transport reviews

Run commands from the repository root with the pinned Node and pnpm versions.
Rendered checks need Chrome, Edge, or Chromium. Database-backed sections also
need the [PostgreSQL tools and package builds](../database/README.md).
Some browser sections load the separate local reference pack.

## Focused automated checks

`pnpm test` runs the default page suites. Select a named section directly or
choose it using `pnpm test --menu`.

| URL family | Suite |
| --- | --- |
| `/` and `/home` | `pnpm test home entry` |
| `/dashboard` | `pnpm test dashboard` |
| `/account` | `pnpm test account` |
| `/staff` | `pnpm test staff` |
| `/support` | `pnpm test support` |

For transport and authority, use `pnpm test cases http`,
`pnpm test staff workspace-http`, `pnpm test support-http signed-in`, and the
`identity-route` section under Account and Staff. These use synthetic or
injected dependencies. The [database guide](../database/README.md) covers
real transaction, lock, privilege, and migration checks.

### Account browser checks

```sh
pnpm test account browser
pnpm test account browser-intake-recovery
pnpm test account browser-access-layout
pnpm test account browser-mobile
```

The menu also exposes focused session, passkey, and Intake sections. Use
`pnpm test account passkey-preview` for synthetic rename, removal and paging.
Actual passkey ceremonies use the device workflow.

## In-memory case conversation preview

Run `pnpm test cases conversation-preview` and open the printed loopback URL.
Optional `--port NUMBER` selects the port. The isolated Next host mounts the
saved feature components with synthetic operations. Stop it with Ctrl-C.

## Connected native Auth and cases

Run the [connected fixture](../database/synthetic-browser-run.test.mjs) for the
native sign-in, account setup, Case assignment, and Staff reply walkthrough.

```sh
pnpm test synthetic-browser connected --disposable
```

Open the printed `localhost` URL with the same origin throughout. The private
`browser-inputs.json` contains synthetic passwords, codes, and TOTP URIs.
Keep it private. Sign up and verify the two founders, Client, and ordinary
Staff. Sign in, enroll TOTP, and acknowledge each recovery batch. Use the
first founder to prepare Staff and assign the Client's Case. Sign in as the
assigned Staff member, reply, then verify the Client sees the reply once.
Check Keep working, Lock now, second-tab concealment and reentry.

The disposable launcher creates its own socket PostgreSQL cluster and checks
registered migration history. Ctrl-C stops the host and removes its database,
private inputs, and temporary app. The launcher reports the owned scope for
any cleanup retry. See [Auth session policy](../../src/features/authentication/authentication-guide.md#current-session-facts-versus-resource-access)
and [Case authority](../../src/features/tax-filing-cases/README.md#the-backend-is-retained).

### Restricted Neon development flow

Use only after separate approval of the exact plan, role, target, empty
baseline, and exclusive writer window. Keep other writers stopped through
cleanup. Delivery remains in the capture transport.

```sh
pnpm test synthetic-browser connected --neon-development \
  --plan /ABSOLUTE/REPOSITORY/docs/output/neon-pg18-rehearsal-2026-11-07/proposed-neon-plan.json \
  --secrets /ABSOLUTE/REPOSITORY/.env.neon-development-roles.json
```

Recover ambiguous receipts inside the fixture's recorded IDs and retain its
private manifest if cleanup fails. The held owner-local `--preview` mode reads
historical metadata. Use `--disposable` for current checks.
[Local operator guide](../../scripts/prepare-local-tax-filing-cases.md).

## Composed conversation layout acceptance

```sh
pnpm test cases conversation-host --preview
pnpm test cases conversation-host --run
pnpm test support browser-signed-in --run --flows-only
pnpm test account browser-access-layout
```

Use the same pinned Case, Staff, Account and Support source. Test the desktop
and phone views for each authorized role. Check contextual Back, queue and
history scrolling, reply focus, hidden-tab concealment, return and pagination.
On Staff details check the
[workspace detail slot](../../src/features/staff-workspace/README.md#routes-and-module-integration).
The native Case fixture checks sessions and services on disposable PostgreSQL.
Support's browser fixture supplies synthetic responses. Build Mail and Worker
before using the configured native mail fixture. If local PostgreSQL cannot
allocate shared memory, use the existing disposable Linux fixture workflow.

### Shared notifications

Run `pnpm test authentication-client browser --toast-only` for the shared
Sonner notification host, or `pnpm test authentication-client dialog-review`
for dialog focus. Use the isolated loopback host and installed Chromium.

## Paper Trail recovery pages

### Native behavior and limits

Unmatched document routes use `src/app/global-not-found.tsx`. Matched route
errors use the nearest error boundary. A missing page returns 404 before
streaming. An already-started stream can retain 200 with `noindex`. The 404
keeps its localized heading and Home and footer links usable before scripts.
Hydration adds menu, theme and language controls. Malformed document IDs and
the production-disabled slideshow use the same 404. Protected admission and
JSON API failures use their own handlers.

### Production error-page integration

From the repository root, after a coordinated Web production build:

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs http
```

The runner starts the standalone build on loopback with a credential-free
fixture. It checks status, locale, malformed record URLs, HTML links and
localized `noindex` metadata. Add `--no-report` for terminal-only results.
To reuse an existing credential-free fixture, set
`ERROR_PAGES_ORIGIN=http://localhost:3100` on the runner and
`BETTER_AUTH_URL=https://web-fixture.example.invalid` on the fixture process.

### Production 404 before JavaScript

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs bootstrap
```

Use the same build, local reference pack and Chromium. This runs the HTTP
checks, verifies the 404 markup, links and theme before scripts, and checks
menu, locale and Home navigation after hydration.

### Slow recovery layout

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs layout
```

The disposable fixture delays navigation and footer by at least 650 ms. It
checks reflow, focus, scroll, Back and segment Retry in both locales at
320, 390 and 1440 px. Use `--menu` to select a section. See the
[Auth configuration checks](../../src/features/authentication/authentication-guide.md#built-server-configuration-profiles)
for sign-in configuration and social artwork.

<a id="dated-verification"></a>

### Recovery page evidence

- November 8 Paper Trail and root-crash recovery. [Application](../../../../docs/output/error-pages-states/implementation/final-retained/review.json) · [Private fault](../../../../docs/output/error-pages-states/implementation/lazy-candidate-BB6/private-qa/review.json) · [Visual study](../../../../docs/output/error-pages-states/visual-critique.md) · [Language review](../../../../docs/output/language-review/error-pages-states/language-proposals.md).
- November 8 editable Canvas review. [Checkpoint](../../../../docs/output/error-pages-states/canvas-implementation/checkpoint.json) · [Sync receipt](../../../../docs/output/error-pages-states/canvas-implementation/sync-receipt.json).
- November 12 standalone 404 with working footer links before scripts. [Release coordination](../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).
- November 13 consolidated coverage and 62 equivalent evidence removals. [Public receipt](../../../../docs/output/error-pages-states/implementation/css-global-f6j3/public-qa/review.json) · [Private receipt](../../../../docs/output/error-pages-states/implementation/lazy-candidate-BB6/private-run.json).

<a id="accepted-rollout-5f17bf3--november-13-2026"></a>
## Dated evidence

Existing local records cover the [November 7 disposable walkthrough](../../../../docs/output/connected-auth-case-flow-2026-11-07/checkpoint.md),
the [November 8 reviewed Neon run](../../../../docs/output/neon-browser-flow-2026-11-08/checkpoint.md),
and [November 13 release coordination](../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).
The reported `5f17bf3` rollout evidence covers signed-in Dashboard and public
route smoke. The four real signed-in detail views and physical keyboard
acceptance have separate scopes.

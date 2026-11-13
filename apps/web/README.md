# Jambo Finance web

`@jambo-finance/web` is the Next.js App Router application. It contains bilingual
public pages, authentication and account setup, and the Account, Staff Workspace
and guest support pages in the [route index](#route-index).

Start with the root [project instructions](../../AGENTS.md) and local
[execution board](../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).
That board owns changing acceptance/deployment status. Private runtime settings are
not included in the checkout. `NODE_ENV` selects framework mode; the configured
`DATABASE_URL` selects data. Local/ngrok and deployed testing target the existing
development Neon under the environment contract, with no automatic production cutover.

## Commands

Run from the repository root using the pinned Node/pnpm versions:

```sh
pnpm --filter @jambo-finance/web dev
pnpm --filter @jambo-finance/web lint
pnpm --filter @jambo-finance/web typecheck
pnpm --filter @jambo-finance/web build
pnpm --filter @jambo-finance/web start
```

`dev` starts Next development; `build` creates production output; `start` serves
that build. `typecheck` generates Next route types then runs TypeScript. These
commands change caches/build files and may start a listener. Coordinate shared
runtime/build ownership before execution. A build is not a database migration.
See [package.json](package.json) and the root lockfile for actual versions.

## Route index

Add `/en` or `/sw` before the paths below, as in `/en/account/intake`.
Segments in brackets stand for values such as case or ticket IDs.

### Public pages

- `/` opens the locale homepage. A request without a locale follows next-intl routing.
- `/home` opens the same homepage through its alias.
- `/about` describes Jambo Finance and its founders.
- `/blog` opens the Blog index.
- `/help` opens the bilingual Help hub. Search filters the locale's public FAQ text
  in the browser. Guide disclosures and links keep account support and case conversations distinct.
  Each guide requests its own responsive photo when opened. The single column uses
  the phone crop through 670 CSS pixels; the side-by-side layout uses the wide crop.
  [Photo credits and crop details](public/licenses/help-assets.json) cover both sizes.

The homepage and its alias link to Dashboard when the current session allows access.

### Sign-in and account setup

- `/sign-in`
- `/register`
- `/verify-email`
- `/forgot-password`
- `/reset-password`
- `/challenge`
- `/setup-authenticator`
- `/replace-authenticator`
- `/setup-passkey`
- `/recovery-codes`
- `/setup-complete`
- `/staff-invitation`

See the [Auth guide](src/features/authentication/authentication-guide.md) and the
[Staff Workspace guide](src/features/staff-workspace/README.md) for invitation handling.

### `/dashboard`

- `/dashboard` shows tax-question progress and draft selection and supports session recovery.
- `/dashboard/intake` starts Intake or opens the draft chooser.
- `/dashboard/tax-filing-cases/[caseId]/intake` opens that case's authorized Intake draft.
- `/dashboard/tax-filing-cases/[caseId]/conversation` opens that case's conversation.
- Opening the Dashboard or returning after the browser hid it makes one private
  `GET /api/account/dashboard` request. The response contains current session access
  and the authorized draft summary. Window focus alone triggers no request.
- Access checks use a static page skeleton. A return to a previously rendered
  Dashboard preserves the last layout and scroll space while private content is
  concealed. The idle warning shares the existing session controls.

See the [Dashboard route](src/app/%5Blocale%5D/%28client%29/dashboard) and
[Dashboard checks](tests/browser/README.md#focused-automated-checks).

### `/account`

- `/account` opens profile and security settings from **My account**.
- `/account/intake` redirects to the localized `/dashboard/intake`.
- `/account/tax-filing-cases/[caseId]/conversation` redirects to the same case's
  conversation under the localized Dashboard.
- `/account/support` lists the client's support tickets.
- `/account/support/[ticketId]` opens a signed-in support ticket.

Session recovery returns the same viewer to the authorized draft, ticket or
conversation. Dashboard is the fallback when there is no work destination,
access is gone, or the identity changes. Temporary failures keep their Retry action.

See the [Account route files](src/app/%5Blocale%5D/%28client%29/account),
[Auth guide](src/features/authentication/authentication-guide.md),
[case conversation guide](src/features/tax-filing-cases/README.md),
[support guide](src/features/general-support/README.md) and
[Account tests](tests/browser/account.test.mjs).

### `/staff`

- `/staff` opens the Staff Workspace overview.
- `/staff/account` opens profile and security settings.
- `/staff/administration/invitations`
- `/staff/administration/members`
- `/staff/administration/removal-requests`
- `/staff/work/conversations` lists case conversations.
- `/staff/work/conversations/[caseId]` opens a case conversation.
- `/staff/work/general-support` opens the general support queue.
- `/staff/work/general-support/[ticketId]` opens a general support ticket.

See the [Staff route files](src/app/%5Blocale%5D/%28staff%29/staff),
[Staff Workspace guide](src/features/staff-workspace/README.md),
[case conversation guide](src/features/tax-filing-cases/README.md),
[support guide](src/features/general-support/README.md) and
[Staff tests](tests/browser/staff.test.mjs).

### `/support`

- `/support` starts a guest support request.
- `/support/[ticketId]` opens the ticket after guest verification.

See the [guest support route files](src/app/%5Blocale%5D/%28public%29/support),
[guest support guide](src/features/general-support/README.md#g1c-guest-screens)
and [guest support tests](tests/browser/support.test.mjs). The
[browser test guide](tests/browser/README.md#focused-automated-checks) lists
commands for running the route suites and named sections.

### Recovery and development preview

- `/[...rest]` shows the localized not-found page for unmatched paths.
- `/preview/slideshow` previews the Auth layout in development.

## Find the behavior

```text
src/app/[locale]/
  layout.tsx                         locale document, metadata, fonts and providers
  (public)/page.tsx                   homepage composition
  (public)/_components/              route-private hero, journey and continuation
  (public)/blog/                     Blog index, local messages loader and page styles
  (authentication)/                  authentication and account setup pages and layout
  error.tsx, not-found.tsx            localized native recovery boundaries
src/app/api/
  auth/[...all]/route.ts              admitted Better Auth operations
  onboarding/[...action]/route.ts     account-setup facade; stable public API path
  session-policy/                    status, activity and lock Route Handlers
src/components/
  public/                            shared public header/footer/navigation
  imagery/                           prepared photo shared by the homepage and Blog
  branding/, theme/, navigation/      logo, favicon, theme and locale controls
  controls/, ui/                     application wrappers and upstream shadcn source
  error-pages/                       shared recovery composition
src/features/
  authentication/                    route composition, transient flow and forms
  staff-session/                     concealment, warning/activity/lock controls
  tax-filing-cases/                   case conversations, support team and picker
src/server/                          Auth/session, case services, DB and mail adapters
src/database/                        Drizzle schema; migrations remain separate
src/email/                           localized typed content and HTML/text rendering
src/localization/                    next-intl routing, request and navigation
message-catalogs/                    English and Tanzanian Swahili catalogs
migrations/                         immutable SQL, snapshots and journal
scripts/                            explicit operator commands; never app startup
```

The route files are framework entrypoints. Follow their imports into the feature
or server owner instead of treating every folder as a separate service. The
`onboarding` API URL remains a compatibility contract even though source uses
account-setup terminology. `src/server` contains ordinary application policy and
maintained-library integration, not an additional deployed service.

The [Auth UI guide](src/features/authentication/authentication-guide.md) traces route, provider,
store and client ownership. The [server Auth guide](src/features/authentication/authentication-guide.md#server-behavior)
explains transaction-bound factors/session access. The
[Case support guide](src/features/tax-filing-cases/README.md) explains conversation
permissions and exact retry. [Staff session controls](src/features/staff-session/README.md)
conceal content; their [server boundary](src/server/staff-session/README.md) still
requires current admission. None of these controls grants preparation/document authority.

## Rendering and assets

English `/en` and Tanzanian Swahili `/sw` use next-intl navigation and catalogs.
Public homepage content is prepared on the server; controls and native finite motion
use small client components. The approved journey is vertical on all screens;
household content and all five FAQ answers remain visible. The registration action
is a real locale-aware `/register` link. Its destination requires valid instance
configuration; footer destinations retain their individual implementation limits.

The Blog index is `/en/blog` or `/sw/blog`. Its Server Component and metadata use
the route's server-only loader for `message-catalogs/blog/{en,sw}.json`; Blog copy
is not added to every route's translation request. The visible empty state is
intentional: no articles, authors, dates or article routes have been invented.

Public pages and normal recovery screens use one `PublicFooter`. Their
`public-page` wrapper in `components/public/public.css` is a column with a minimum
viewport height. The footer's automatic top margin uses any remaining space, so
it meets the bottom of a short page and follows long content without covering it.
Keep the footer a direct child of that wrapper. Homepage header placement remains
inside the hero; Blog and recovery pages use the shared surface header. The
independent root-crash document keeps its minimal, provider-free recovery design.

Outfit supplies UI/brand text and primary actions; original Finger Paint400 is only
for the bronze greeting. Keep the official logo artwork intact, standard next-themes
startup, and React-owned theme favicons. See the
[error-page guide](tests/error-pages/README.md#native-behavior-and-limits) for native fallback limits.

Journey pictures use documented `getImageProps`, responsive optimizer AVIF sources
and prepared WebP recovery. Selected qualities are Register95, Verify90,
Situation100 and Documents95. Hero/contact/bronze retain their reviewed prepared
exceptions. Preserve dimensions, framing, source/license notices and usable stills;
measured Chrome selected-theme delivery is not a universal engine/no-JavaScript promise.
Offline Sharp work never runs here; Next's normal optional Sharp remains with its
installation script denied. [Public licenses](public/licenses) ship with assets.

## Checks and operational boundaries

- [Auth checks](src/features/authentication/authentication-guide.md#verification): pure/client/request checks and
  isolated native PostgreSQL suites; production-profile checks are configuration based.
- [Case/database checks](tests/database/README.md): schema, migration chain, grants,
  transactions, provisioning and races in owned fixtures.
- [Browser reviews](tests/browser/README.md): synthetic preview and current connected
  disposable/explicit Neon modes, with distinct side effects and cleanup ownership.
- [Error integration](tests/error-pages/README.md): actual built-server HTTP behavior
  and separately recorded browser/native recovery limits.

The CI workflow also checks lint/types and final web/Nginx container delivery;
that smoke does not execute all behavioral suites. Operator scripts have individual
preview/apply/target/recovery runbooks. Never run them as application bootstrap or
assume a test filename means it contacts no existing database.

The root local `docs/` pack is excluded from Git and Docker; runtime/build/CI must
not depend on it. It preserves masters, licenses, dated reports and design sources.
With that pack present, run `node docs/scripts/check_architecture.mjs` from the
repository root to check the route index and local links. List each page once as
a bullet starting with its path in backticks, without the locale prefix.

The exact former restoration ZIP is unavailable. Current source changes do not
refresh old PDF/ZIP snapshots or certify language, accessibility, real devices,
field performance, live mail or tax readiness. The board and dated receipts record
actual checks, failure limits and the still-unmet performance targets.

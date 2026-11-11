# Jambo Finance web

`@jambo-finance/web` is the Next.js App Router application. It contains the bilingual
public homepage, Blog and error pages, configured-instance authentication/account setup,
three staff session-control API entries, and reusable case-conversation UI/services.
The case conversation feature is not yet a routed client portal or Staff Workspace.
Preparation assignment, general support tickets, document custody, signing and
mail workers are separate work; source presence does not establish their completion.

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

## Client Dashboard and public entry

The client Dashboard and public homepage are available in English and Swahili.

- `/dashboard` opens the client Dashboard with the welcome, tax-question progress,
  draft selection and session recovery.
- Opening the Dashboard or returning after the browser hid it makes one private
  `GET /api/account/dashboard` request. The response contains current session access
  and the authorized draft summary. Window focus alone triggers no request.
- Bare `/` follows next-intl's locale routing. The localized public homepage and
  its `/home` alias link to Dashboard once the current session is admitted.

See the [Dashboard route](src/app/%5Blocale%5D/%28client%29/dashboard) and
[Dashboard checks](tests/browser/README.md#focused-automated-checks).

## Find the behavior

```text
src/app/[locale]/
  layout.tsx                         locale document, metadata, fonts and providers
  (public)/page.tsx                   homepage composition
  (public)/_components/              route-private hero, journey and continuation
  (public)/blog/                     Blog index, local messages loader and page styles
  (authentication)/                  eight explicit account/sign-in pages and layout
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
src/server/                          Auth/session, case services, DB and SES adapters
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

The [Auth UI guide](src/features/authentication/README.md) traces route, provider,
store and client ownership. The [server Auth guide](src/server/authentication/README.md)
explains transaction-bound factors/session access. The
[case UI guide](src/features/tax-filing-cases/README.md) and
[case services](src/server/tax-filing-cases/README.md) explain conversation permissions
and exact retry. [Staff session controls](src/features/staff-session/README.md)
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
[error-page guide](src/components/error-pages/README.md) for native fallback limits.

Journey pictures use documented `getImageProps`, responsive optimizer AVIF sources
and prepared WebP recovery. Selected qualities are Register95, Verify90,
Situation100 and Documents95. Hero/contact/bronze retain their reviewed prepared
exceptions. Preserve dimensions, framing, source/license notices and usable stills;
measured Chrome selected-theme delivery is not a universal engine/no-JavaScript promise.
Offline Sharp work never runs here; Next's normal optional Sharp remains with its
installation script denied. [Public licenses](public/licenses) ship with assets.

## Checks and operational boundaries

- [Auth checks](tests/authentication/README.md): pure/client/request checks and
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
The exact former restoration ZIP is unavailable. Current source changes do not
refresh old PDF/ZIP snapshots or certify language, accessibility, real devices,
field performance, live mail or tax readiness. The board and dated receipts record
actual checks, failure limits and the still-unmet performance targets.

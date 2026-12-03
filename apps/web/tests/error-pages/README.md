# Paper Trail recovery pages

The Web app renders localized recovery screens with the shared public
navigation and links. Unmatched document routes use
`src/app/global-not-found.tsx`. Matched route errors use their local boundary.

## Native behavior and limits

A missing page returns 404 before streaming. An already-started stream can
retain 200 with `noindex`. Client errors retain the received HTTP status.
The independent 404 includes its localized heading, Home and footer links in
HTML so those links work without JavaScript. Hydration adds menu, theme, and
language controls. Malformed document IDs and the production-disabled slideshow
enter the same 404 path. Protected admission and JSON API failures have their
own handlers.

## Production error-page integration

Run from the repository root after a coordinated Web production build.

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs http
```

The runner serves the standalone build briefly on loopback using a
credential-free fixture. It checks status, locale, direct malformed-record
URLs, visible HTML links, and localized `noindex` metadata. Add `--no-report`
to keep results in the terminal.

Reuse an existing credential-free fixture with the explicit loopback origin
and `BETTER_AUTH_URL=https://web-fixture.example.invalid` set on that process.

```sh
ERROR_PAGES_ORIGIN=http://localhost:3100 pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs http
```

## Production 404 before JavaScript

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs bootstrap
```

Use the same production build, local reference pack and Chromium browser. This
section runs the HTTP checks and tests initial 404 markup, links and theme
before scripts. It also checks menu, locale and Home navigation after hydration.

## Slow recovery layout

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs layout
```

The disposable loopback fixture delays the navigation and footer for at least
650 ms. It checks reflow, focus, scroll, Back, and segment Retry in both locales
at 320, 390, and 1440 px. Use `--menu` to choose a section. See the separate
[Auth configuration checks](../../src/features/authentication/authentication-guide.md#built-server-configuration-profiles)
for sign-in configuration and social artwork.

## Dated verification

Local reference pack receipts retain the distinct verification milestones:
- November 8 Paper Trail application and root-crash recovery. [Application](../../../../docs/output/error-pages-states/implementation/final-retained/review.json) · [Private fault](../../../../docs/output/error-pages-states/implementation/lazy-candidate-BB6/private-qa/review.json) · [Visual study](../../../../docs/output/error-pages-states/visual-critique.md) · [Language review](../../../../docs/output/language-review/error-pages-states/language-proposals.md).
- November 8 editable Canvas review and source sync. [Checkpoint](../../../../docs/output/error-pages-states/canvas-implementation/checkpoint.json) · [Sync receipt](../../../../docs/output/error-pages-states/canvas-implementation/sync-receipt.json).
- November 12 standalone 404, including working footer links with scripts disabled. [Release coordination](../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).
- November 13 consolidated coverage and 62 verified duplicate evidence removals. [Public receipt](../../../../docs/output/error-pages-states/implementation/css-global-f6j3/public-qa/review.json) · [Private receipt](../../../../docs/output/error-pages-states/implementation/lazy-candidate-BB6/private-run.json).

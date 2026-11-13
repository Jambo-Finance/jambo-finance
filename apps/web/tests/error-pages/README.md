# Production error-page integration

Run after one coordinated ordinary production build:

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs
```

The script starts the existing standalone build briefly on localhost without
database, Auth-secret or AWS credentials. It checks English and Swahili missing
pages, nested and nonlocalized unknown paths, dotted paths, an unsupported
locale, and the absence of private fixture routes from the production
application. After any locale redirect, the final response must be HTTP 404.

Checks require localized recovery content, a usable same-locale Home link and
the shared public navigation and footer links in the returned HTML. They also
require one localized title and metadata description, noindex and absence of
inherited homepage OG/Twitter artwork. The runner checks the recovery content
and head for accidental query or diagnostic echo. The heading and links must
come from document markup outside the script transport.

The production matrix also checks malformed guest, Account and Staff ticket
URLs, malformed Client and Staff case URLs, and the production-disabled
slideshow preview. Both locales must return HTTP 404 directly at the requested
URL. These checks use fictional malformed identifiers. The owned loopback
bridge supplies a fixed synthetic production ingress profile only to the exact
protected document paths under test. It omits cookies and blocks API paths.

An already running, coordinated production server can be reused:

```sh
ERROR_PAGES_ORIGIN=http://localhost:3100 pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs
```

Only exact HTTP loopback origins with an explicit port are accepted, and
redirects cannot leave the runner's loopback bridge. To reuse a server, point
the command at a credential-free production process started with
`BETTER_AUTH_URL=https://web-fixture.example.invalid` and its actual loopback
host and port. The runner starts and stops only the test bridge in reuse mode.
The default HTTP section writes
`test-results/error-pages/production.json`. Add `http --no-report` for a
terminal-only result.

## Production 404 before JavaScript

With the same production build, local reference pack, and Chrome, Edge, or
Chromium installed, run:

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs bootstrap
```

This runs the HTTP assertions and opens actual production 404 documents at
390 and 1440 px. It disables JavaScript for English, Swahili, unsupported-locale,
and dotted paths and for the malformed record URLs and slideshow preview.
It checks the original URL, localized recovery content, viewport fit, the shared
header and footer, and working Home and footer About links. For a subset of the
pages it holds bootstrap scripts and checks that releasing them preserves the
recovery and navigation layout. The script-disabled fallback uses the light
theme. The browser saves dark and light from the homepage, checks both 404
palettes before external scripts, then uses the 404 theme control and mobile
menu after hydration. It switches the mobile 404 language while preserving the
missing path, follows Home to verify the saved theme and checks that a client
router navigation reaches the 404 document in that theme.
The runner prints results and removes the browser profile.

## Slow recovery layout

With the existing workspace dependencies, the local reference pack, and Chrome,
Edge, or Chromium installed, run:

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs layout
```

All sections are available through `--menu`. The layout section mounts the real
404 and locale error boundary in a disposable loopback Next fixture. It holds the
deferred navigation and footer for at least 650 ms, then compares the same
recovery content, action rectangles, focus, and scroll at 320, 390, and 1440 px
in both locales. It also checks a native 404 status and verifies that Retry
recovers the fixture's failed segment with chrome held or loaded. The Back
checks cover both actual browser history and the same-locale homepage fallback.
The runner prints its checks and removes its temporary app and browser profile.
The separate production HTTP section checks actual application routing and metadata.

Run the maintained Auth configuration-profile check separately:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/authentication-production.mjs
```

That runner owns configured-enabled and unconfigured/denied Auth page/API methods, real locale registration links and exact social-PNG delivery checks. Production mode alone does not close Auth. They are not duplicated here. Native segment/root failure, stable retry and already-started streaming behavior require a private disposable fixture; crash triggers never ship as application routes. Keyboard, focus, contrast, theme hydration, reflow and rendered Swahili checks complement these HTTP assertions. Neither suite proves deployment, field performance or native language approval.

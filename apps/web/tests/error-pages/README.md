# Paper Trail recovery pages

Recovery screens use the shared public header, footer, Outfit font, paper
illustration and localized copy from `message-catalogs/error-pages/{en,sw}.json`.
Workstream chat `Website Error Pages & Recovery` (`01a1ba3b-b1bb-7763-b039-55c0d57c85f5`).

## How a missing page reaches the screen

Next's pinned `experimental.globalNotFound` convention serves
`app/global-not-found.tsx` for unmatched document requests at HTTP 404. The
standalone document renders the recovery content, public header and footer
links in its initial HTML. The mobile menu and theme and language controls
become interactive after hydration. With scripts disabled, the footer links
and recovery Home link still work at all widths. The shared theme provider
applies the saved preference through its inline initialization and uses the
site's light default with scripts disabled. Proxy supplies the locale from the
URL and leaves next-intl in charge of the normal language redirect and cookie.
Dotted document paths keep direct routing and receive the same locale
selection. Missing subresources use Next's ordinary asset handling.

Malformed IDs on the guest, Account and Staff support ticket pages and the
Client and Staff case conversation pages use the same document. Proxy checks
the decoded ID shape after the configured-origin gate and marks the request.
A same-locale Next rewrite sends it to an unmatched path so Next returns its
own HTTP 404 at the requested URL. Production requests for the slideshow preview
use this path too. The page validators and record authorization still run for
requests that reach their routes.

`app/[locale]/not-found.tsx` and `app/not-found.tsx` retain the existing boundary
UI for `notFound()` from within a matched route. The locale boundary selects
metadata from validated route parameters without re-entering request translation
configuration during error recovery.

## How an unexpected failure recovers

`app/[locale]/error.tsx` is a Next Client Component boundary. Its `retry`
comes from Next and re-fetches and re-renders the failed segment. The recovery
heading, illustration and actions stay mounted while `React.lazy` loads the public
navigation and footer. The unexpected-error boundary focuses its heading on a
new error without scrolling. Loading the chrome preserves keyboard focus.

Both segment boundary views reserve the public header's responsive height and
anchor the recovery panel below it. The panel stays in place as the footer
arrives. The standalone 404 loads the same shared styles and Outfit font
directly because Next bypasses the layout.

`app/global-error.tsx` replaces the failed root document. Its small
`GlobalErrorDocument` uses fixed bilingual catalogs, essential inline CSS, the
state-free official logo and ordinary document links. It works independently
of the regular header, locale and theme providers, database and Auth code, and
the global stylesheet. The root fallback uses a fixed ivory palette, and its
English and Swahili home links work without the application router.

The shared header and footer receive explicit homepage and section destinations
on error pages. Their defaults preserve homepage fragment navigation. On a
segment 404, Go back uses native browser history and can leave the site. A
direct visit without prior history replaces the error URL with the locale home.
The explicit Home link is available throughout recovery.

## Native behavior and limits

- Before streaming, a missing page returns 404. Once streaming has begun, its
  response can remain 200 with native `noindex`. A client crash leaves the
  already received HTTP status intact. The framework sets the response status
  independently of the decorative number.
- Next 16.4.5 can use an empty `__next_error__` bootstrap document when an
  already-matched page throws `notFound()`. Unmatched document requests take the
  independent global route. Protected route admission retains its own response.
- Next's client router follows a Flight 404 with a document navigation to the
  requested URL. Direct entry and in-app navigation use the same recovery
  document and saved theme.
- Ordinary client error boundaries retain previously resolved page and layout
  metadata. The unexpected fallback adds `noindex`, and the active page keeps
  its title, description and social metadata. A homepage failure can therefore
  retain its public OG image declaration. Missing-page metadata and the
  independent global document supply their own titles and descriptions. Keep
  private values out of page metadata.
- Form and challenge validation, session and access denial, revision conflicts,
  rate limits and JSON APIs stay with their existing owners. Origin-down gateway
  pages are an infrastructure responsibility.

## Production error-page integration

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

## Related verification

Run the [Auth configuration-profile checks](../../src/features/authentication/authentication-guide.md#built-server-configuration-profiles)
for Auth admission, registration links and social artwork. Use private disposable
fixtures for native root failure and already-started streaming. Crash triggers
stay outside the production route tree. Keyboard, focus, contrast, theme
hydration, reflow and rendered Swahili checks complement the HTTP assertions.
Deployment, field performance, assistive-technology certification and native
language approval require separate evidence.

## Verification history

The links in this section resolve in the local reference pack. The tests above
list their own runtime prerequisites.

- **November 8, 2026 · Paper Trail application (`04d28e6`).** The accepted
  build passed 23 production HTTP checks. The separate Auth profile passed 37
  route checks and six image checks. Private fixtures verified that an immediate
  `notFound()` returns 404 and an already-started stream can return 200 with
  `noindex`. An independent root crash retained recovery even after the
  homepage's stylesheet and font had loaded. The study compared Wayfinding,
  Familiar View and Paper Trail. The owner selected the document illustration
  and kept the bilingual root fallback's simpler system-font presentation.
  [Application receipt](../../../../docs/output/error-pages-states/implementation/final-retained/review.json)
  · [Private fault receipt](../../../../docs/output/error-pages-states/implementation/lazy-candidate-BB6/private-qa/review.json)
  · [Visual study](../../../../docs/output/error-pages-states/visual-critique.md)
  · [Language review](../../../../docs/output/language-review/error-pages-states/language-proposals.md).
- **November 8, 2026 · OpenDesign Local Codex.** Local Codex updated the
  existing canvas with eight public recovery boards and two root-fallback
  boards. Native review covered 32 locale, theme and viewport states, plus
  four Inspector locale values. The accepted source mirror contained 495
  files. The standalone HTML samples were generated from source and rendered.
  The two historical archives retain their original dates and bytes.
  [Canvas checkpoint](../../../../docs/output/error-pages-states/canvas-implementation/checkpoint.json)
  · [Sync receipt](../../../../docs/output/error-pages-states/canvas-implementation/sync-receipt.json).
- **November 12, 2026 · Standalone 404 (`9a5e7a5`).** The production
  candidate with shared navigation passed 41 HTTP, 50 Chromium bootstrap
  and 13 slow-layout checks across the recorded runs. The footer About link
  worked with scripts disabled. Hydrated checks covered the mobile menu, saved
  theme, locale switch and router navigation. The combined alpha at `b78898b`
  also passed its production build and 404 browser runner. Exact deployment
  acceptance has its own release checkpoint.
  [Release coordination](../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).
- **November 13, 2026 · Cleanup.** Two maintained guides became one. The
  existing runner kept all three sections and its menu. Auth removed its
  duplicate English slideshow status assertion because the error suite checks
  both locales. The evidence audit removed 62 byte-identical working copies,
  reducing the local implementation evidence from 380 to 318 files. The
  extra language-review pointer was folded into the history above. Exact dated
  inputs, screenshot evidence and fixture receipts remain available.
  [Public receipt](../../../../docs/output/error-pages-states/implementation/css-global-f6j3/public-qa/review.json)
  · [Private receipt](../../../../docs/output/error-pages-states/implementation/lazy-candidate-BB6/private-run.json).

# Paper Trail recovery pages

Recovery screens use the shared public header, footer, Outfit font, paper
illustration and localized copy from `message-catalogs/error-pages/{en,sw}.json`.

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

`app/[locale]/error.tsx` is a normal Next Client Component boundary. Its `retry`
comes from Next and re-fetches/re-renders the failed segment. The fixed recovery
heading, illustration and actions stay mounted while `React.lazy` loads the public
navigation and footer. The unexpected-error boundary focuses its heading on a
new error without scrolling. Loading the chrome preserves keyboard focus.

Both segment boundary views reserve the public header's responsive height and
anchor the recovery panel below it. The panel stays in place as the footer
arrives. The standalone 404 loads the same shared styles and Outfit font
directly because Next bypasses the layout. The root crash fallback supplies
its own essential styles.

`app/global-error.tsx` replaces the failed root document. Its small
`GlobalErrorDocument` uses fixed bilingual catalogs, essential inline CSS, the
state-free official logo and ordinary document links. It deliberately does not
import locale/theme providers, the regular header, database/Auth code or the
failed global stylesheet. Its fixed ivory appearance is independent of a saved
theme. English and Swahili home links also work without the application router.

The shared header and footer receive explicit homepage and section destinations
on error pages. Their defaults preserve homepage fragment navigation. On a
segment 404, Go back uses native browser history and can leave the site. A
direct visit without prior history replaces the error URL with the locale
home. The explicit Home link is available throughout recovery.

## Native behavior and limits

- Before streaming, a missing page returns 404. Once streaming has begun, its
  response can remain 200 with native `noindex`. A client crash changes no already
  received HTTP response. The decorative number never sets a response status.
- Next 16.4.5 can use an empty `__next_error__` bootstrap document when an
  already-matched page throws `notFound()`. Unmatched document requests take the
  independent global route. Protected route admission retains its own response.
- Next's client router follows a Flight 404 with a document navigation to the
  requested URL. Direct entry and in-app navigation use the same recovery
  document and saved theme.
- Ordinary client error boundaries cannot replace previously resolved page/layout
  metadata. The unexpected fallback adds `noindex`, while the active page retains
  its title/description/social metadata. A homepage failure can therefore retain
  its public OG image declaration. Duplicate React titles/descriptions are avoided.
  Missing-page metadata and the independent global document own their specific
  titles/descriptions. Private values must never enter page metadata in the first
  place.
- Form/challenge validation, session/access denial, revision conflicts, rate limits
  and JSON APIs remain with their existing owners. Origin-down gateway pages
  remain an infrastructure responsibility.
- English/Swahili source and fit checks do not establish native-language approval,
  assistive-technology certification, deployment or a field-performance result.

## Verification

After a coordinated standard build, run the maintained checks described in
`tests/error-pages/README.md`. The separate Auth production-profile check verifies configured-enabled and
unconfigured/denied pages/APIs plus real registration links; runtime mode alone
does not close Auth. Real crash,
streaming, delayed-chunk, focus and retry checks use disposable copies with private
fixture routes; those routes are never part of the production application.

# Paper Trail recovery pages

The public missing-page and unexpected-error screens share `PublicErrorPage`, the
CSS paper illustration, existing public header/footer, controls and Outfit font.
The separate `message-catalogs/error-pages/{en,sw}.json` catalogs own recovery copy;
navigation/footer wording still comes from the existing public catalogs.

## How a missing page reaches the screen

`app/[locale]/[...rest]/page.tsx` calls native `notFound()` from both the page and
its metadata function. The metadata signal matters: Next's client recovery then
selects the same localized missing-page metadata as the initial response.
`app/[locale]/not-found.tsx` selects fixed metadata from its validated route
parameters. It avoids re-entering request translation configuration while metadata
for an invalid locale is already being recovered.

The locale layout still rejects unsupported locales with `notFound()` during
rendering. Its metadata guard returns generic English missing-page metadata for
that case, preventing recursive metadata failure. The existing static locale
parameters, navigation, cookie and theme-library ownership are retained.

`app/not-found.tsx` handles the nonlocalized fallback in Next's default document.
It uses the same public screen and a fresh client provider wrapper with an explicit
English locale. A server `NextIntlClientProvider` would inherit request formats,
time zone and clock even with explicit locale/messages; that request configuration
is unavailable on some nonlocalized paths. The client wrapper avoids that implicit
inheritance. It is separate from the root-crash fallback.

## How an unexpected failure recovers

`app/[locale]/error.tsx` is a normal Next Client Component boundary. Its `retry`
comes from Next and re-fetches/re-renders the failed segment; it does not replay a
form submission. The larger decorated body uses standard `React.lazy`/`Suspense`,
so healthy pages do not need its full client dependency graph. `ErrorRecoveryPending` retains
the same fixed explanation and real Retry/Home actions while that body loads.
The loaded body focuses its heading when mounted or given a new error identity.
No error object, diagnostic message or identifier is rendered or logged here.

The scoped `public-error-page.css` joins the existing `app/globals.css` imports.
This keeps one shared stylesheet request with the same declaration values. The
independent root fallback still supplies its own essential styles.

`app/global-error.tsx` replaces the failed root document. Its small
`GlobalErrorDocument` uses fixed bilingual catalogs, essential inline CSS, the
state-free official logo and ordinary document links. It deliberately does not
import locale/theme providers, the regular header, database/Auth code or the
failed global stylesheet. Its fixed ivory appearance is independent of a saved
theme. English and Swahili home links also work without the application router.

The regular shared header/footer receive explicit homepage/section destinations
on error pages. Their defaults preserve homepage fragment navigation. Browser Back
may leave the site; without a prior history entry it falls back to the locale home.
The explicit Home action always remains available.

## Native behavior and limits

- Before streaming, a missing page returns 404. Once streaming has begun, its
  response can remain 200 with native `noindex`. A client crash changes no already
  received HTTP response. The decorative number never sets a response status.
- In the pinned Next 16.4.2 paths tested, initial error recovery uses Next's minimal
  `__next_error__` HTML shell and the original Flight payload to render the UI.
  The recovery content is not promised without JavaScript. A plain, unbranded
  control reproduced this behavior; no custom transport was introduced.
- Ordinary client error boundaries cannot replace previously resolved page/layout
  metadata. The unexpected fallback adds `noindex`, while the active page retains
  its title/description/social metadata. A homepage failure can therefore retain
  its public OG image declaration. Duplicate React titles/descriptions are avoided.
  Missing-page metadata and the independent global document own their specific
  titles/descriptions. Private values must never enter page metadata in the first
  place.
- Form/challenge validation, session/access denial, revision conflicts, rate limits
  and JSON APIs remain with their existing owners. No experimental `forbidden`,
  `unauthorized` or `global-not-found` convention is enabled. Origin-down gateway
  pages remain an infrastructure responsibility.
- English/Swahili source and fit checks do not establish native-language approval,
  assistive-technology certification, deployment or a field-performance result.

## Verification

After a coordinated standard build, run the maintained checks described in
`tests/error-pages/README.md`. The separate Auth production-profile check verifies configured-enabled and
unconfigured/denied pages/APIs plus real registration links; runtime mode alone
does not close Auth. Real crash,
streaming, delayed-chunk, focus and retry checks use disposable copies with private
fixture routes; those routes are never part of the production application.

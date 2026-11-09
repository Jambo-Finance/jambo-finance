# Production error-page integration

Run after one coordinated ordinary production build:

```sh
pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs
```

The script starts the existing standalone build briefly on localhost with a deliberately enabled local Auth opt-in, while passing no database, Auth-secret or AWS credentials. It does not build, install, send Auth input, create an account or contact an external service. It checks native missing-page handling in English and Swahili, nested and nonlocalized unknown paths, a dotted path excluded from the locale proxy, an unsupported locale, and the absence of private fixture routes from the production application. Locale redirects may occur first; the final native missing-page response must be404.

Checks cover one localized error title and description, noindex, absence of inherited homepage OG/Twitter artwork, absence of private fixture URLs, and no form or query/diagnostic echo in the available recovery content/head. When native server markup includes the recovery UI, it also checks one shared header/footer and real locale-home/section links. In the dated Next16.4.2 checks, native error recovery may instead return an empty `html#__next_error__` shell and let the original Flight payload render the UI in the browser. The test recognizes and records only that exact shell shape, retains strict status/head/privacy checks, and does not claim complete SSR/no-JavaScript content. A separate browser check must verify the complete shared shell, visible copy, actions and settled metadata. A minimal plain-not-found control reproduced this framework behavior; it is not hidden with a custom transport or fake status. Next Flight may legitimately encode the requested route/search state; this test does not treat native transport state as visitor-facing error copy or replace the transport to hide it. The report records every robots declaration rather than assuming native automatic noindex and metadata exports produce a single tag.

An already running, coordinated production server can be reused:

```sh
ERROR_PAGES_ORIGIN=http://localhost:3100 pnpm --filter @jambo-finance/web exec node tests/error-pages/production.mjs
```

Only exact HTTP loopback origins with an explicit port are accepted, and redirects cannot leave that origin. Reuse mode does not start, stop or reconfigure that server. The caller owns its production configuration and build provenance. Results are written to `test-results/error-pages/production.json` with the build ID when this script owns the host.

Run the maintained Auth configuration-profile check separately:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/authentication-production.mjs
```

That runner owns configured-enabled and unconfigured/denied Auth page/API methods, real locale registration links and exact social-PNG delivery checks. Production mode alone does not close Auth. They are not duplicated here. Native segment/root failure, stable retry and already-started streaming behavior require a private disposable fixture; crash triggers never ship as application routes. Keyboard, focus, contrast, theme hydration, reflow and rendered Swahili checks complement these HTTP assertions. Neither suite proves deployment, field performance or native language approval.

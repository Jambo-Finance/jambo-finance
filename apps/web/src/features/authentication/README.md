# Onboarding UI: code walkthrough and debugging guide

This feature includes the November 7, 2026 owner-selected connected native
onboarding batch and the earlier six-screen UI fixture. The normal application
routes `/en/register` and `/sw/register` now use real Better Auth operations when
the explicit local-development configuration is enabled. They contain no fixture
notice, sample-code controls or captured-email controls. The local application
uses the configured SES sender; the isolated browser runner retains captured mail
for its synthetic accounts. Production returns404 for all eight Auth pages and
the local-only Auth/setup HTTP handlers, even when the development flag is set.

## Run the real local flow

From the repository root, `pnpm --filter @jambo-finance/web dev` runs Next's normal
`next dev` command. Its ordinary network binding makes the public homepage
available through the dev server's LAN address as well as localhost. Pass
`--hostname localhost` when a loopback-only listener is wanted. The CLI also
accepts ordinary Next options such as `--port 3001`; the Auth/upstream settings
and existing tunnel must use the matching port.

Private development settings require `JAMBO_LOCAL_AUTH_ENABLED=true` and one
exact canonical `BETTER_AUTH_URL`, alongside the existing database/Auth/SES
settings. HTTP-only testing uses `http://localhost:3000`. Cross-device testing
uses the owner's selected exact `https://<assigned-host>.ngrok-free.dev` origin
and additionally requires `JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN=http://localhost:3000`.
That upstream describes the existing ngrok forwarding target; it is not another
public sign-in origin. Do not commit the private settings. Restart the dev server
after an origin change so the Auth singleton, cookie configuration, redirect
rules and passkey relying-party scope all agree.

`configuration/local-authentication.ts` admits only explicitly enabled development,
the configured full origin and selected native endpoint/method pairs. HTTPS mode
validates the observed ngrok forwarding shape before restoring the public URL for
native Auth; it does not accept every hostname in the ngrok domain family. The
API handlers check admission before importing the server runtime. Unsupported
methods return404 rather than Next's automatic HEAD/OPTIONS responses. `proxy.ts`
applies the same admission to Auth HTML before ordinary next-intl routing.
Forwarded headers alone do not authenticate a network peer, and local plain-HTTP
Auth requests are not admitted as a second origin while HTTPS mode is selected.

In HTTP mode the standard `next.config.ts` host-matched redirects canonicalize
reachable 127.0.0.1/[::1] Auth HTML aliases to localhost. In HTTPS mode the same
eight EN/SW paths redirect from localhost, those loopback aliases and the private
LAN IPv4 addresses already listed in `allowedDevOrigins` to the selected HTTPS
origin. Host matching uses the upstream port; locale, path and query survive.
The public homepage remains reachable at the LAN address. The pinned Next Proxy
adapter normalizes loopback hostnames and can turn an absolute Proxy redirect
into a relative loop, so the standard config owns these redirects. Production
emits no rules, the canonical HTTPS host never redirects to itself, and API
mutations are never redirected across origins.

Keep the complete flow on the selected canonical origin. HTTPS supplies the
secure origin needed by native Secure cookies and WebAuthn; physical device
support still needs acceptance. Localhost
cookies do not transfer to that hostname, and existing localhost passkeys are
scoped to their original relying-party ID; the ngrok hostname needs its own
native passkey registration. Password plus authenticator/recovery sign-in remains available.
The frontend still keeps QR/recovery plaintext only in its mounted provider,
never in persistent browser storage. A document reload, origin change or locale
remount resumes server facts and may require explicit replacement when the
plaintext batch has been lost.

The existing SES sender now optionally reads `SES_FEEDBACK_ADDRESS` for delivery
failure/complaint forwarding. It remains separate from `SES_FROM_ADDRESS` and
ordinary `SES_REPLY_TO_ADDRESS`. Verifying a test inbox in SES changes neither
its mailbox provider nor domain MX records. Sandbox delivery still requires a
verified recipient. A successful SDK submission alone is not inbox-delivery proof.
The November7 local run used owner-confirmed simulator feedback before its live
verification email. New email visual templates remain a separately owned design
deliverable; the current verification callback still supplies its localized text.

## Start with the separate test boundaries

The original preview exercise tests the React screens, translations, layout, focus, pending
states and recovery-batch interactions. It does not create a user, send an email,
scan a real authenticator QR code or add a device passkey. Only `123456` succeeds
as the sample authenticator code. Sample recovery codes start with `DEMO`.

The separate owner-local native smoke actually calls the installed Better Auth
handlers using `jambo_web_local` against the local development database. It captures
the SES transport and removes its exact synthetic records afterward. Its successful
42-check combined result is a historical native-only receipt. The new connected
browser runner exercises real forms, native cookies, verification, TOTP and batch
acknowledgement with test-owned accounts and captured email. See
`tests/authentication/README.md` for the different test boundaries.

## Follow one application request through the files

1. Next.js opens `app/[locale]/(authentication)/register/page.tsx`. Its route group
   is a folder for sharing a layout; `(authentication)` never appears in the URL.
   The other seven pages follow the same small pattern. They select their own
   metadata and ask the common renderer for the native content.
2. The route-group `layout.tsx` checks the explicit local configuration and locale, then
   renders the existing header, slideshow and `AuthenticationLayout` once around
   the changing page. Its single `NativeOnboardingRouteProvider` survives same-locale
   page transitions, keeping the QR/recovery-code/version tuple in private memory.
   The global locale layout and shared frame remain unchanged.
3. `onboarding-page.tsx` loads the selected locale's existing eight page catalogs
   and common labels. The native content supplies the active screen's `Page`
   messages; metadata reads the current URL's page JSON and remains non-indexable.
   Both the route layout and renderer reject disabled or production requests.
4. `onboarding-native-route.tsx` connects the native screen to the normal
   next-intl router. After status is settled, it replaces the URL with the screen
   selected from current server facts. Opening a setup URL is not permission to
   skip registration, verification or current-batch acknowledgement.
5. `onboarding-screen.tsx` selects the panel component. Each panel asks
   `useOnboarding()` for progress and operations. It does not import the database,
   an Auth server, SES or a native Auth client.
6. `onboarding-native-provider.tsx` supplies the existing maintained native client
   and setup facade. `onboarding-context.tsx` is the shared UI contract. The old
   `onboarding-preview-provider.tsx` remains a fixture owner and is not mounted by
   application Auth routes.

`onboarding-native-routes.ts` lists registration, email verification, sign-in,
challenge, authenticator setup, recovery codes, optional passkey and completion.
Anonymous email/challenge URLs choose an entry form only: the native verifier
still requires its signed challenge cookie. The verification return goes to the
localized `/verify-email?onboarding=sign-in`; native errors reuse the existing
expired/invalid-link messages. The return hint proves no verification. The final
completion button returns to the localized homepage, not a protected case resource.

`onboarding-introduction.tsx` uses the standard localized pathname to choose the
supporting card's heading and description. Header language/theme controls, logo,
slideshow and the existing shared Button remain their existing owners.

## How the retained preview model works

`onboarding-state.ts` is a plain TypeScript model: it has no React, network or
database dependencies. `initialOnboardingProgress()` creates the empty starting
record. `advanceOnboarding(progress, event)` returns a new record after an allowed
event. For example, email verification requires registration first; opening
authenticator setup requires verified email.

Recovery codes need an exact batch ID. The ID is an opaque string, matching the
server's version-ID concept rather than assuming an incrementing database number.
Saving batch A does not acknowledge replacement batch B. Regeneration changes
`recoveryVersion`, clears `acknowledgedVersion` and resets the later optional
passkey choice. The screen also remembers which version its checkbox described.
It sends that version with acknowledgement and refuses stale results.

These rules prevent misleading screen progression. They are not authorization:
real protected resources must read the current server session, factor evidence
and application access policy even if the browser shows a completed checklist.

## What the earlier preview exercise implements

- **Registration:** reads the native form values on submit; validates name, email,
  password length and confirmation; associates errors with fields; focuses the
  first invalid input. Passwords are not trimmed. Success resets the form before
  moving to email verification. Failure preserves the typed draft for correction.
- **Email verification:** exposes check, resend, countdown, expired/invalid/consumed
  link feedback and continuation. The sample confirmation is a test operation,
  not a claim that opening an email link has authenticated someone.
- **Authenticator setup:** switches between the sample QR and manual setup key;
  copies the displayed key with feedback; accepts one six-digit input, including
  paste, with an appropriate mobile keyboard. Wrong/expired codes stay on this page.
- **Recovery codes:** displays ten sample codes; copies them or prepares a text
  download; requires the exact-batch checkbox; confirms replacement in a native
  dialog. Cancel is initially focused. Escape closes it and restores trigger focus.
  Successful replacement clears acknowledgement and focuses the new list.
- **Optional passkey:** accepts a friendly label and displays cancellation,
  unavailable-device and duplicate feedback. Adding and skipping both have a
  completion path. This sample does not call `navigator.credentials`.
- **Completion:** shows the verified-email/authenticator/recovery checklist and
  whether the optional passkey was added or skipped. Its final button explains the
  test boundary; no live tax intake or case destination is activated.

The preview registration Sign in control is deliberately disabled with an
explanatory title. Native mode provides working sign-in and challenge panels.

## Why the request helper has refs and state

`useOnboardingAction()` in `onboarding-screen.tsx` centralizes `pending`, `error`
and `notice`. React state causes the button/status display to update. The
`inFlight` ref changes immediately, so a second click cannot start another request
before React has painted the disabled button. The `lifecycle` counter changes on
unmount; a late result cannot navigate or update a panel that has already gone away.
The helper clears old messages, awaits the operation, reports its result, and
releases pending state in `finally` only while that panel remains current.

The provider has a similar revision check for its simulated delay. Reset/jump
cancels old fixture work. `viewRevision` keys a React Fragment, so restarting the
same route remounts its form and clears uncontrolled input values as well as errors.

The provider uses `useSyncExternalStore` because changing locale remounts the locale
segment. A normal component-local state provider lost progress on that remount in
the browser test. The store keeps only synthetic progress in the current browser's
memory. Its server snapshot is a stable empty value; user/request data is never
written into it. It uses no cookies, sessionStorage, localStorage or database.
Reloading the document resets the exercise. Do not reuse this preview store as a
live authentication/session store.

All four forms use `method="post"`. Before JavaScript attaches, a native fallback
must not place a password or code into a GET query string. This does not supply a
server action or enable a real endpoint.

## Shared field layering

`components/controls/text-field.tsx` renders a native label/input pair, creates a
stable ID when one was not supplied and joins hint/error IDs into
`aria-describedby`. An error replaces that field's hint rather than appending a
second explanation underneath it. The error remains visible and connected to the
input, while the form summary is announced without duplicating a large error box.

`password-field.tsx` composes TextField with the shared Button and a local visibility
boolean. It preserves autocomplete and switches only the input's type. Its short
visible Show/Hide text has a separate, full, field-specific accessible name; the
changing action name uses an ordinary button rather than `aria-pressed`.
`verification-code-field.tsx` also composes
TextField. It is one native text input with numeric keyboard, one-time-code
autocomplete and six-character bounds, avoiding custom six-box keyboard behavior.
Native input props/ref continue through the wrappers. `form-fields.css` owns their
base appearance; authentication sets their tokens and composition in its own CSS.
The homepage's upstream Button primitive and global locale layout are unchanged.

## The wider layout, field split and light tint

`layout.css` now caps the whole composition at `90rem` (1440px). Its two tracks are
`minmax(18rem, 26rem)` for the supporting card and `minmax(0, 42rem)` for the form.
The form therefore grows to 672px without continuing indefinitely on a huge screen.
`gap: clamp(2rem, 5cqw, 6rem)` gives a fluid, bounded separation: the measured XL
view has a 416px side card, 96px gap and 672px form.

The panel is a named inline-size container. In `onboarding.css`, the fields begin
as one column; `@container authentication-panel (min-width: 26rem)` changes the
group to two equal columns. It measures available **panel content space**, so a
large browser with a narrow panel cannot force unusable tiny inputs. Name/email
share the first row; password/confirmation share the next. `align-items: start`
keeps input tops aligned even when one field has a hint.

Neither the panel nor the form has a fixed height or `overflow-y: auto`. Compact
desktop spacing fits tested registration screens at 1280×720 and 1024×768; phones
retain normal document scrolling to keep all fields and messages reachable.
No clipping or hidden overflowing form content is used. Extreme zoom, unusually
short windows or longer unreviewed copy can still require document scrolling.

`--authentication-photo-shade` is `rgb(5 4 9 / .1)` in light mode and transparent
in dark mode. A gradient layer applies that uniform 10%-opacity dark tint over the
photograph in both layout sizes. It is not a measured 10% perceptual-luminance
reduction. The existing edge washes and 5px glass-panel backdrop blur remain.
Panel opacity was increased so the form carries more visual weight.

The owner's latest width/columns/tint selection deliberately refines the live
canvas's older fixed 480px form. The canvas itself was not changed.

## Translation ownership

Each screen has `en.json` and `sw.json` below
`message-catalogs/authentication/<semantic-page-name>/`. Change the page's visible
copy or metadata there. Repeated test/footer labels live in `shared`, and the
standard request loader merges namespaces. Native route content receives the eight
page catalogs for the selected locale and gives each active panel its own messages;
the original preview renderer supplied only one page at a time. The earlier UI-batch checks covered
320 paired text entries; this historical count is not a current catalog total or
native Tanzanian Swahili language review. Later language and metadata receipts
are recorded separately in the current learning checkpoint.

## Debug by following the failing layer

| Symptom | First place to inspect |
| --- | --- |
| Wrong title or copy in one language | That page's JSON, then `localization/request.ts` and `onboarding-page.tsx` |
| Wrong supporting-card text after navigation | Route mapping and `onboarding-introduction.tsx` |
| Fields stay stacked when the panel is wide | Named panel container and field query in `layout.css` / `onboarding.css` |
| Thin desktop form or insufficient gap | Main tracks, maximum width, panel maximum and gap in `layout.css` |
| Wrong inline validation/focus | `RegistrationForm`, `validateRegistration`, then TextField IDs |
| Button stays pending or late navigation occurs | `useOnboardingAction`, provider revision and component lifetime |
| Old recovery checkbox continues after replacement | Current batch ID, checked version and acknowledgement callback |
| Step transition loses newly generated codes | Layout-owned native provider, active account/session/version and unexpected-rotation reconciliation |
| Full reload or locale remount loses codes | Expected private-memory boundary; server resume requires explicit replacement when plaintext is gone |
| URL shows the previous step | Native route synchronizer and current status/loading/write state |
| Production shows an Auth screen or handler | Explicit local configuration, route admission and production HTTP checks; treat as a blocker |

## Checks and practical limits

Run the pure UI model checks from the repository root:

```sh
pnpm --filter @jambo-finance/web exec node --test tests/authentication/onboarding-state.test.mjs
```

This runs 20 focused cases without a database: gate ordering, optional outcomes,
opaque/mismatched/invalid batches, regeneration, immutable reset and registration
validation boundaries. The production build also checks types; lint checks the
whole web workspace. Rendered review covers EN/SW, day/night, 320–1920px widths,
desktop validation, keyboard dialog behavior, clipboard feedback, locale retention
and both optional passkey outcomes. Download preparation succeeded, but actual file
delivery was not confirmed by the in-app browser. Development console warnings
were observed; they are recorded without claiming a verified cause or zero warnings.

## Page metadata and existing social-preview artwork

`getOnboardingMetadata()` in `onboarding-page.tsx` reads each page's JSON
`Metadata.title`, `Metadata.description` and the six setup pages' `Metadata.imageAlt`. The title and
description are reused in the normal page metadata, Open Graph and Twitter card.
One `socialPreviewImage` object holds the page's static PNG path,1200×630
dimensions, `image/png` type and localized alt text; both card formats reference
that same object. This avoids different filenames or descriptions drifting apart.

The screen name selects a PNG under `/images/authentication/social-previews/`.
`nativeOnboardingRoutes[screen]` supplies the clean page path. Sign-in and challenge
reuse their existing title/description and have no new social-preview image.
The locale layout's
existing `metadataBase` turns these relative paths into absolute
`https://jambofinance.com/...` metadata URLs. No submitted account data, query
string, token or recovery code participates in either URL or image generation.
Open Graph uses `en_US` / `sw_TZ`; the existing `sw` route and catalogs remain.

The six warm-ivory images preserve the existing English artwork. Both locales
have their own metadata/alt text and share the same static image; site day/night
themes also share it. No translated artwork, new visual design or image-rendering
service was added. The source's exact Outfit/logo, mounted illustrations and both
Canvas2D ribbon layers were rendered before capturing lossless PNG masters.
Only an export container outside the artwork was sized to1200px; the editable
source remained unchanged. Lossless zlib recompression preserves every scanline
and all non-IDAT PNG chunks, with original masters retained in local docs.

The app receives six ordinary public PNG files,92,359–112,607 bytes each. These
are metadata assets, so they do not use `next/image`: no body image is rendered,
no preload is added and no drawing code is bundled into the form. Browser review
observed no sharing-image resources in twelve EN/SW page contexts plus two dark
registration contexts. That is a bounded local observation, not a crawler or
deployment result. A social scraper can request the image directly when the
associated page is eventually available; the form does not need to download it.

The artwork is generic and publicly served; the page's access policy is separate.
The existing `noindex, nofollow`, route-layout guard and page-renderer guard are
retained under the explicit local configuration. The earlier export's standalone
check returned404 for all twelve Auth fixture URLs and checked Auth endpoints while all six PNGs returned200 with
correct MIME and exact hashes. Adding an image does not open an Auth route.

The bounded export/integration receipt is
`docs/output/authentication-email-readiness/og-images/checkpoint.json` in the
local documentation pack. Native Swahili review and actual social-platform
preview/crawler acceptance remain pending.

## Connected native onboarding

`NativeOnboardingExperience` remains the separately mountable real-operation
experience used by the isolated host. The application route group now shares its
`NativeOnboardingContent` and native provider through the layout-owned route bridge.
Its routes and HTTP handlers are explicitly local-development-only and return404
in production. Importing the reusable experience alone opens no handler.

An isolated Next host loads `getNativeOnboardingMessages(locale)`, passes its exact
public loopback `origin`, and renders `NativeOnboardingExperience`. The loader reads
the eight selected-locale page catalogs plus common labels. It never imports local
design/docs artifacts. The experience supplies the active page's translator and
owns internal screen navigation. This isolated host does not depend on the normal
application routes and separately supplies native Auth and setup facade transport.

### The request path and actual ownership

`onboarding-authentication-client.ts` calls the installed Better Auth client/plugins:
signup, verification resend, password/passkey signin, TOTP/recovery verification,
enrollment/restoration, code generation, passkey enrollment and signout. Native
cookies remain browser-owned. No returned session token becomes browser state.
Each operation observes its own `Retry-After`, including a passkey options GET;
safe error codes select known catalog keys instead of displaying raw API text.

`onboarding-native-store.ts` turns those outcomes into a coherent temporary screen
state. `onboarding-native-provider.tsx` connects it to React with
`useSyncExternalStore`. A provider instance owns one store, with no module-global
account/secret registry. SSR creates only empty initial state and makes no request.
The isolated host can preserve a mounted provider through locale-prop changes.
Application same-locale step navigation also preserves it. A full document reload
or locale-segment remount loses private memory and resumes through the server;
there is deliberately no persistent or module-global secret registry.

`server-adapters/authentication/onboarding.ts` reads the current account setup facts.
It resolves the supported native session before its transaction, locks user then
session, reads explicit safe columns in one statement and rechecks wall-clock
expiry after its reads. It returns email/factor/batch/passkey facts and session ID;
it selects no password, cookie token, authenticator secret or recovery plaintext.
Contradictory or unavailable state fails closed. `setupComplete` means verified
email, confirmed authenticator and acknowledgement of the current recovery batch.
It never grants staff, case, document, export or signing authority.

`onboarding-http.ts` supplies the existing request function mounted by the
development-only application handlers or isolated host:

```text
GET  /api/onboarding/status
POST /api/onboarding/acknowledge-recovery-codes
     {"recoveryCodesVersion":"the-version-paired-with-visible-codes"}
```

The host supplies the trusted origin. The facade enforces exact URL/Host/Origin
and same-origin Fetch Metadata, bounded JSON input and private/no-store responses.
Acknowledgement invokes the existing caller-transaction/exact-batch helper; it
does not implement a second recovery system. Application handlers additionally
require the canonical local origin and explicit development admission before
importing the server. The isolated host mounts the same functions in its separate
transport; importing the facade opens no route.

### Follow one real account

Signup initiates verification; its successful response is not a signed-in session.
The verification link changes the native email-verification fact. The return hint
`?onboarding=sign-in` chooses a panel only; it is not proof that an email was verified.
Password signin is still required, and an already enrolled account may return a
native pending TOTP challenge instead of a session. The challenge panel supports
an authenticator or unused recovery code. Verified passkey signin proceeds directly.

Starting authenticator setup requires the current password. Native `enable`
returns the TOTP URI and recovery codes immediately, with our committed batch UUID.
The store keeps that tuple in memory. `qrcode.react` renders the private URI as an
inline SVG locally; it never sends it to an external QR or image service. Manual
entry uses the same native URI's key. Reopening pending setup calls native
`getTotpUri` after password confirmation, instead of replacing the scanned secret.

The first valid TOTP rotates the native session and stores proof. The controller
preserves the original recovery codes only for this expected enrollment rotation
and matching account/version. It then shows those codes. Copy/download do not
acknowledge them; the unchecked checkbox and Continue submit their exact UUID.
An unexpected account/session/batch change clears old code/QR material.

If plaintext was lost on reload, the server still knows which batch exists and
whether it was acknowledged. The UI offers explicit password-confirmed generation
of a replacement and explains that old codes stop working. It does not add a new
HTTP endpoint around native server-only `viewBackupCodes`. After a lost generation
response it reconciles before offering another explicit action; after a lost
acknowledgement response it can confirm the exact saved UUID without generating
another batch. Passkey enrollment remains optional and native ceremony failure
does not become success merely because some key is now present on the account.

### Why the lifecycle guards exist

One busy guard prevents overlapping writes from this controller. A revision changes
when a write begins; read tickets distinguish overlapping status requests. An old
response therefore cannot restore the previous account after a newer signin or
replace a newer snapshot. Forms are keyed by screen/account/session to reset typed
drafts and stale action results when identity changes. Passwords stay within their
individual form submission; codes and URI never enter persistent browser storage,
URLs, serialized server props, logs or server-rendered page HTML.

`awaitCurrent(epoch, operation)` also checks every returning native write before
its branch changes state. A component cleanup increments the revision and clears
the store. Late signup, resend, challenge or logout responses then return an
unconfirmed result without overwriting a fresh flow. A rejected old request cannot
clear the new flow's QR/codes either. This guards UI lifetime, not server rollback:
an already issued HTTP write may have committed and must be reconciled on resume.

Logout clears transient secrets first, then calls the confirmed server wrapper.
Failure keeps a blocking retry view and rejects other controller writes. Native
success confirms revocation before the UI publishes signed-out state.

The host callbacks are coordination signals, not authorization:

- `onSessionChange(null)` conceals the previous view before identity/factor/batch
  work; subsequent safe setup facts still require a fresh protected server request.
- `onComplete(status)` follows the user's completion button and a fresh setup read.
- `onSignOut()` fires only after confirmed native logout.

Keep the provider mounted to receive its focus/visibility rechecks. A callback
cannot observe changes after the component is unmounted. Domain services must
recheck the current session, applicable policy and permissions after lock waits;
no browser callback or setup flag supplies that authority.

### Verification and remaining gates

`pnpm --filter @jambo-finance/web test:auth onboarding` runs the progression,
maintained-client, transient-state and disposable server-boundary checks. The
broader `test:auth` command includes them after existing native race suites.
The isolated case host owns browser form/cookie verification, captured email and
test-owned record cleanup. Its flow is real Auth/PostgreSQL with synthetic accounts,
not ownership verification of a real mailbox. Source-hashed evidence belongs in
the current local learning checkpoint.

Public exposure, staff idle/recovery/resource policy, generation-bound established
session assurance, live SES feedback/suppression, Neon and actual-device passkey
sync/PIN/biometric acceptance remain separate gates. Native Swahili acceptance is
also pending. No canvas replacement or production factor policy is selected here.

## Session policy and explicit reauthentication

The later session-policy batch implements server-owned idle/lock/absolute and
generation-bound resource assurance. Its actual backend walkthrough lives in
`src/server-adapters/authentication/README.md`; target rollout and public exposure
are still separate. The safe `session-policy-contract.ts` DTO reports state and
server deadlines, not resource or staff permission. Application identity chooses
staff/client policy; request bodies never choose it.

`NativeOnboardingExperience` accepts an optional `reauthenticationKey`. The host
changes this key for an explicit Sign in again action. The provider then clears
temporary QR/codes, invalidates outstanding responses and keeps the sign-in or
current challenge panel visible. Status polling cannot take the old completed
account back to the completion screen. Alternate setup navigation and mutations
are blocked while this intent is active.

The store remembers the previous native session ID. A success-shaped response
followed by that same session cannot finish reauthentication. A confirmed new
native sign-in clears the intent; the host still checks current policy and actual
case permissions before restoring protected content. This is not cookie clearing,
server logout or an in-place unlock. The old locked sign-in group stays locked.

The provider publishes `onSessionChange(null)` throughout reauthentication.
`finish()` also refuses completion while the intent remains active. An unconfirmed
logout retains its blocking retry view rather than allowing this new screen intent
to bypass revocation. Full primary-factor sign-in is the supported unlock/step-up
path; a recovery-code sign-in alone remains restricted by the server.

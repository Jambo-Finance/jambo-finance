# Onboarding UI: code walkthrough and debugging guide

This is the November 7, 2026 owner-selected agent implementation of the six-screen
onboarding UI batch. Open `/en/register` or `/sw/register` on the development
server. These screens use explicitly labeled synthetic data. Production returns
404 for them, and no public Better Auth handler has been added.

## Start with the two different things being tested

The browser exercise tests the React screens, translations, layout, focus, pending
states and recovery-batch interactions. It does not create a user, send an email,
scan a real authenticator QR code or add a device passkey. Only `123456` succeeds
as the sample authenticator code. Sample recovery codes start with `DEMO`.

The separate owner-local native smoke actually calls the installed Better Auth
handlers using `jambo_web_local` against the local development database. It captures
the SES transport and removes its exact synthetic records afterward. Its successful
42-check combined result is not evidence that this browser UI is connected to it.
See `tests/authentication/README.md` for the different test boundaries.

## Follow one request through the files

1. Next.js opens `app/[locale]/(authentication)/register/page.tsx`. Its route group
   is a folder for sharing a layout; `(authentication)` never appears in the URL.
   The other five pages follow the same small pattern. They select a semantic
   screen name, request metadata and ask the common renderer for their content.
2. The route-group `layout.tsx` checks development mode and the locale, then
   renders the existing header, slideshow and `AuthenticationLayout` once around
   the changing page. The test notice and controls sit in the footer, outside the
   form. This layout owns the preview provider; the global locale layout is unchanged.
3. `onboarding-page.tsx` gets the selected page's JSON and shared labels. It sends
   only `Page` and `Common` messages to that screen's client provider. Its metadata
   helper reads the same page's `Metadata` keys and marks the fixture non-indexable.
   Both the route layout and renderer reject non-development requests.
4. `onboarding-screen.tsx` selects the panel component. Each panel asks
   `useOnboarding()` for progress and operations. It does not import the database,
   an Auth server, SES or a native Auth client.
5. `onboarding-preview-provider.tsx` currently answers those operations with
   synthetic success/failure. `onboarding-context.tsx` describes their input/output
   shape. This is a UI contract, not a finished live-auth adapter.

`onboarding-introduction.tsx` uses the standard localized pathname to choose the
supporting card's heading and description. Header language/theme controls, logo,
slideshow and the existing shared Button remain their existing owners.

## How progress works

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

## What each panel actually implements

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

The registration Sign in control is deliberately disabled with an explanatory
title because sign-in pages were outside this six-screen batch.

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
standard request loader merges namespaces. The client receives the active page's
messages rather than all six page catalogs. The earlier UI-batch checks covered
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
| Locale switch loses sample progress | Stable preview-store snapshot/subscription; never put passwords in it |
| Restart leaves typed values | `viewRevision` Fragment remount and reset handler |
| Test controls cover an action | Their close/focus handler; they close after a selection or restart |
| Production shows a fixture screen | Both development guards and production HTTP checks; treat as a blocker |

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
`Metadata.title`, `Metadata.description` and `Metadata.imageAlt`. The title and
description are reused in the normal page metadata, Open Graph and Twitter card.
One `socialPreviewImage` object holds the page's static PNG path,1200×630
dimensions, `image/png` type and localized alt text; both card formats reference
that same object. This avoids different filenames or descriptions drifting apart.

The screen name selects a PNG under `/images/authentication/social-previews/`.
`onboardingRoutes[screen]` supplies the clean page path. The locale layout's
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
The existing `noindex, nofollow`, route-layout development guard and page-renderer
guard are retained. The final standalone check returned404 for all twelve Auth
fixture URLs and checked Auth endpoints while all six PNGs returned200 with
correct MIME and exact hashes. Adding an image does not open an Auth route.

The bounded export/integration receipt is
`docs/output/authentication-email-readiness/og-images/checkpoint.json` in the
local documentation pack. Native Swahili review and actual social-platform
preview/crawler acceptance remain pending.

## Before connecting real browser Auth

Do not simply replace the provider and assume this contract is sufficient. The
current backend does not auto-sign-in after email verification, while the canvas
continues directly into setup. Native TOTP initialization and recovery regeneration
also require password/re-authentication inputs that this sample controller does
not yet model. The next integration design must explicitly settle the server-owned
continuation/re-authentication experience, current-session resume/denial responses,
password-sensitive setup operations and native error mapping.

Then connect maintained Better Auth operations and the existing exact-batch
acknowledgement/current-session boundary, prove browser cookies/CSRF/lock/revocation
behavior and exercise actual HTTPS devices. SES feedback/suppression and live-mail
readiness remain separate gates. Passkey sync/discovery, older devices and PIN or
biometric prompts require real-device evidence. This batch changes no Auth policy,
schema, grants, packages, provider, live-email transport or canvas.

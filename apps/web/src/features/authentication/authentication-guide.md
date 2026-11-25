# Jambo Finance Authentication Guide

Workstream: Auth (FE and Backend).

The ten localized authentication pages use real Better Auth/account-setup
operations at the configured instance origin. `NODE_ENV` selects framework mode,
not access availability or data. Missing/invalid configuration and rejected ingress
return 404; valid configured HTTPS is supported in production runtime mode. The
server permits signup only for the four selected demo addresses; email labels grant
no role. Source support is not deployed/mail/device acceptance.

## Follow a request

1. `app/[locale]/(authentication)/{register,verify-email,sign-in,challenge,setup-authenticator,recovery-codes,setup-passkey,setup-complete}/page.tsx`
   selects page metadata and the shared page renderer. The route group does not
   appear in URLs.
2. The route-group layout mounts the existing frame and `AuthenticationRouteProvider`.
   Same-locale page navigation preserves its private mounted flow. `page-origin.ts`
   waits for a request with Next `connection()` before reading instance settings.
3. `pages.tsx` loads `messages.ts`, selects localized metadata and renders
   `AuthenticationRouteContent`. `routes.ts` owns real route/screen mapping;
   server facts determine which setup/sign-in screen is allowed next.
4. `flow-provider.tsx` connects the UI contract in `flow-context.tsx` to
   `authentication-client.ts` and a private vanilla Zustand store in `flow-store.ts`.
   Atomic replacements publish the session, screen and cleared material together.
5. `screens.tsx` renders panels and calls `useAuthenticationFlow()`. Forms do not
   import database, Auth server or mail modules. `authentication-flow.tsx` composes the
   feature for fixtures and reuse; actual product routes keep Next navigation ownership.
6. The maintained native client handles credentials/MFA/passkeys. The existing
   `/api/onboarding/[...action]` facade reads account setup/acknowledgement state.
   Its public URL is retained for compatibility; source uses account-setup names.

The store handles operation/read revisions, account/session changes, exact recovery
batches, pending plaintext and uncertain outcomes. Late responses cannot restore a
superseded account or overwrite newer state. It has no persistence/devtools layer.
A selected route is not authorization; protected resources still need current server
session, factor, staff/client and exact case access checks.

Client session recovery uses Dashboard as the default. An interrupted work page
can carry a short-lived, same-tab navigation hint through full sign-in. The URL
only carries the recovery flag. The hint contains the path, original account
identifier and exact draft identifier if needed; it holds no credentials, session
proof or draft answers. Native sign-in must confirm the same viewer and the
destination still checks its resource. Confirmed denial sends that recovery
attempt to Dashboard; a transient error remains retryable. Explicit settings
links and ordinary protected deep links retain their destinations.

QR/recovery plaintext stays only in provider memory. Reload, origin/locale remount
or lost material resumes server facts and may require explicit replacement.
Acknowledging batch A never acknowledges replacement batch B. An unconfirmed logout
blocks navigation until retry/reconciliation; clearing UI/cookies alone is not proof
of native revocation. A verification-return hint chooses intent, not identity.

## Configure and run

From the repository root:

```sh
pnpm --filter @jambo-finance/web dev
```

Next accepts ordinary `--hostname`/`--port` options. Private development settings
use `JAMBO_LOCAL_AUTH_ENABLED=true`, one exact `BETTER_AUTH_URL`, and existing
Auth, database and ZeptoMail configuration. Local HTTP uses an explicit localhost origin;
selected ngrok HTTPS additionally uses `JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN` matching
the actual upstream port. Restart the coordinated server after an origin change
so singleton/cookies/redirect/passkey settings agree. Do not expose settings here.

`configuration/authentication-access.ts` checks exact localhost/ngrok/Nginx transport
and origin shapes before native runtime imports. `proxy.ts` applies admission to
Auth HTML before next-intl routing; standard Next config handles selected local
canonical redirects. Public homepage entry uses locale links. Verified TOTP and
passkey sign-ins record a browser-local hint for that entry. The hint survives
logout and contains one bit. Session and resource checks continue to use server
state. On the single-panel registration layout, the sign-in prompt appears
before the first field. On split layouts it appears below Create account. Native
Origin/CSRF, secure cookies, factors and rate limits remain enabled. Private Nginx
ingress, www/apex canonicalization, trusted visitor-IP attribution and actual deployed
settings acceptance are separate responsibilities.

Cookies/passkeys are origin/relying-party specific even when instances share the
development database. Shared encrypted factors require compatible Auth keys.
A localhost passkey does not become a tunnel/main-site passkey by changing a URL.

Verification links, signup codes and password reset use the localized templates
in `src/email/` and the shared ZeptoMail sender in `src/server/email.ts`. These
Auth messages omit Reply-To. Live Auth inbox delivery, received headers, the
fixed password-reset flow and feedback handling still need their own evidence.
Production routes contain no captured-mail or fixture-account controls.
[Auth inbox checklist](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/auth-zeptomail-inbox-checklist.md) ·
[Owner acceptance](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#password-reset-follow-up).

## Password reset

`forgot-password/page.tsx` and `reset-password/page.tsx` are explicit Next route
entries. `password-reset-pages.tsx` loads each page's EN/SW catalog and metadata;
`password-reset.tsx` renders the forms with existing shared controls/frame.
`route-content.tsx` bypasses the account-setup provider for these two routes, so
an existing session cannot redirect someone away from their reset link.

The maintained client sends `requestPasswordReset` and `resetPassword` through
`authentication-client.ts`. Success requires the native acknowledgement. Request
receipts do not reveal whether an email exists. Missing/duplicate/malformed link
parameters are unusable; native endpoints still validate expiry and single use.
Passwords and tokens remain transient page/form state without store persistence.
Auth's language selector preserves query parameters, including duplicates that
must remain invalid. A language/origin/link change clears transient form material.

`password-operations.ts` serializes password sign-in/reset on the existing user-first
lock order. Sign-in rechecks its captured credential and authenticator state after
waiting. Reset delegates native hashing/token consumption/session revocation, then
removes old pending MFA challenges on the same transaction. Actual authenticator,
recovery-code and passkey registrations remain. `challenge-issuance.ts` refuses to
issue a challenge from a provisional session already revoked by reset.

Reset never automatically signs in. An uncertain response clears the form and
offers normal sign-in/a new link; it does not claim the password stayed unchanged.
Reset HTML/native callback responses use `no-referrer`; HTML is private/no-store,
and social metadata does not contain its token. Existing social artwork is retained;
no reset artwork is invented. Browser fixtures are isolated transport/UI evidence,
while disposable PostgreSQL tests cover actual password changes and races.

## Signup email codes and optional passkeys

Signup requests a six-digit verification code through the maintained email-OTP
plugin. `EmailVerificationPanel` uses the shared single `VerificationCodeField`
with numeric input mode, paste and one-time-code autocomplete. The code stays in
the form; it is not persisted in Zustand or browser storage.

`register()` distinguishes the server's `requested` and `unconfirmed` code-request
receipts. A created account whose code request failed can continue with explicit
resend. Neither receipt proves inbox delivery. `resendEmail()` requires the native
`success:true`; `verifyEmailCode()` requires `status:true`, `token:null` and an
authoritative signed-out reread before normal sign-in. After that strict native
acknowledgement, `verified-pending-status` retains the email-verification receipt
only in the current in-memory flow. If the read fails, the verified-email panel
replaces code entry and resend with Continue to sign in. That action retries only
current status, serializes duplicate clicks and preserves the validated next
route and email hint. Existing foreground reads can also finish recovery; neither
path repeats verification or sends another code. A successful authenticated read
clears the receipt and follows ordinary server-owned setup rules instead.

A new registration/sign-in intent, accepted navigation away, invalidation or a
new store clears the pending receipt. It never sets session/factor proof, persists
a code or survives reload. The normal path remains one verification POST and one
status GET; the 30-second resend limit is unchanged. Email ownership is not MFA.
Legacy verification-link returns remain compatible; new resend uses a code.
OTP sign-in/reset/change-email and auxiliary code APIs remain closed.

Run the existing `pnpm test authentication-client email-transport`, `flow-store`
and `route-provider` selections for native acknowledgement, stale-response,
new-intent and duplicate-request coverage. The `browser-email-verification`
selection uses the same isolated browser fixture for EN/SW at 1280 and 360 pixels;
it checks status failures, keyboard retry, foreground recovery, preserved
continuation and normal-path request counts. It records 20 warm submit-to-painted
sign-in samples per profile with synthetic local HTTP, not public/Neon timings.

November 21, 2026 — All 127 focused checks passed: eight email-transport,
77 store and 42 route/provider. Four isolated EN/SW desktop/phone profiles passed
with no console errors, external requests or drift across 176 consumed inputs.
All 80 feedback samples succeeded; p95 was 145.4/144.2 ms for EN desktop/phone and
140.8/142.1 ms for SW. This verifies synthetic UI feedback only; public/Neon p95,
physical-device and independent native Swahili acceptance remain unverified.
The initial local-port denial and an earlier run disqualified by unrelated
Intake source drift are retained alongside the final passing result. Scoped
types, lint, diff and selected English Vale checks passed. Owned temporary apps,
browser and profiles were removed. No live account, mail, database, provider,
normal runtime, commit, push or deployment was changed.
[Scoped patch, checks, hashes and cleanup](../../../../../docs/output/.tmp/auth-email-verification-recovery-2026-11-21/review.json)
retain this batch's evidence.

`passkey-capability.ts` supplies presentation guidance, never authentication.
Missing WebAuthn or an insecure context suppresses the ceremony; an unavailable
built-in authenticator still permits a native other-device/security-key attempt.
Continuing without a passkey becomes primary when appropriate. Cancellation is
neutral, while an unknown server/network outcome remains an error. Lack of a
fingerprint reader alone does not determine support. The server still requires
verified user presence through its existing user-verification policy.

### Sign-in with a passkey from another device

Sign-in has one passkey button. When the browser reports that built-in
verification is unavailable, the first attempt prefers a nearby device.
Rejection or cancellation changes that button to **Use another device**.
The preference travels on the existing native options request. The Auth
options hook asks for WebAuthn `hybrid` and preserves the challenge,
relying-party ID, eligible credentials and required user verification.
The browser decides how to present the phone option. Password and authenticator
sign-in stay available, and credential-manager entries stay under the user's control.

With workspace dependencies installed, run the existing
`pnpm test authentication-client passkey-options`
check. The regular options retain their existing fields and the explicit
nearby-device request adds the chooser hint without changing the challenge
cookie. Use the native `test:auth passkeys` fixture for verification and
deletion ordering. Both checks use synthetic credentials.

## Preview and controls

`preview/provider.tsx`, `preview/tools.tsx` and `setup-state.ts` retain the earlier
synthetic UI exercise. It creates no account and is not mounted by product Auth
routes. Its synthetic progress is not a session store or authorization boundary.
Keep the useful preview/model assertions distinct from real native-library flows.
The connected browser harness captures verification transport for planned synthetic
accounts and never grants identity through its account selector.

Shared controls live in `components/controls`; upstream shadcn primitives remain
unchanged. Form validation/pending/focus behavior belongs in `screens.tsx`; server
validation remains independent. Passwords are not trimmed. Native POST fallback
prevents credentials appearing in a GET query before hydration. The maintained
library owns hashing, factors and recovery; the UI does not implement replacements.

## Language, layout and debugging

Catalogs under `message-catalogs/authentication/<page>/{en,sw}.json` own visible
copy and metadata. Shared repeated labels stay in `shared`. Preserve next-intl
navigation and the approved page-family social artwork; a translated alt does not
translate pixels. New wording needs the project language workflow; source/fit tests
do not establish native review.

`layout.tsx`, `background.tsx`, `header.tsx`, `slideshow.tsx`, `layout.css` and
`screens.css` retain the selected visual composition. This naming pass changes no
geometry, colors, typography, artwork or canvas. Earlier visual/copy trials and
measured limits remain in the dated handoff, not renewed current acceptance.

| Symptom | First source owner |
|---|---|
| Route/configuration returns 404 | `page-origin.ts`, `configuration/authentication-access.ts`, proxy/config |
| Unexpected next screen or stale result | `routes.ts`, `route-content.tsx`, `flow-store.ts` |
| Form validation, focus, pending state | `screens.tsx`, shared field controls |
| Native credential/factor rejection | `authentication-client.ts`, `src/server/authentication` |
| Reset validation, invalid link or uncertain result | `password-reset.tsx`, `password-reset-state.ts`, `password-operations.ts` |
| Exact-batch acknowledgement/state mismatch | `flow-store.ts`, server account-setup/recovery modules |
| Verification wording or HTML/text | email catalogs, `src/email`, server Auth email callback |

[Connected browser review](../../../tests/browser/README.md#connected-native-auth-and-cases)
owns disposable and explicit Neon modes. Do not infer current physical-device,
live-mail, deployed ingress or full recovery acceptance from source or old reports.

## Server behavior

Better Auth owns
password hashing, verification, factor secrets, one-use recovery codes, passkey
signatures and cookies. Application code owns the additional question: **may this
current session perform this particular operation now?** The configured-instance
access boundary supports local/ngrok and deployed HTTPS. The first server hook
enforces the selected exact development signup list before native account creation.
This access change applies no SQL; the current learning checkpoint owns database
migration and live-deployment status.

### Signup email verification

`email-verification-otp.ts` consumes Better Auth's email-OTP plugin without
reimplementing generation, hashing, comparison or one-use consumption. Only
send-verification and verify-email endpoints are registered. The purpose guard
rejects OTP sign-in/reset/change-email; the public ingress allowlist also keeps
those operations closed. Password reset retains its own link flow.

The native signup transaction finishes before code issuance. Under the shared
normalized-email advisory lock, pure SQL discovers and locks the current user
before native lookup can clean expired verification rows. This follows the
user-first lock order used by authenticator operations. Native account lookup
is then bound to that locked ID. A neutral duplicate-signup response's synthetic
ID cannot rotate or send an existing account's code.

Resend removes old identifier rows inside that same transaction before native
issuance. Failure restores the old batch. Native wrong-code/expired/exhausted
rejections commit their defensive counter/cleanup writes before returning an
error; unexpected failures roll back. Delivery intent stays in request memory
until the outer commit, then uses the existing background mail scheduling.

Signup returns a code-request receipt: `requested` or `unconfirmed`. A failed
code request does not undo an already-created account. These receipts never
confirm inbox delivery or grant a session. Codes expire after five minutes,
allow three wrong guesses, are hashed at rest and use database-backed native
endpoint limits. Verification explicitly does not sign in automatically; the
normal password/authenticator or verified-passkey requirements remain.

### Finding the saved authenticator entry

The sign-in challenge uses the email already retained by the Auth flow to
identify the JamboFinance entry in the authenticator app. A fresh tab without
that hint shows generic entry guidance. The help covers names changed inside
the authenticator app and the most recently confirmed entry after replacement.
It uses the existing field description, numeric input and one-time-code
autocomplete. It neither retrieves a TOTP URI nor adds a request.

Run the existing named checks from the repository root after installing the
locked dependencies:

- `pnpm test authentication-client route-provider` checks both languages, missing
  and long email hints, accessible field descriptions and separate recovery help.
- `pnpm test authentication-client browser-recovery-code` checks the rendered
  challenge and recovery path in isolated desktop and phone views.

November 20, 2026 — The shorter EN/SW hint passed all 42 route-provider
checks and four isolated browser profiles, both languages at 1280 and 360 pixels.
Missing and long email hints, field descriptions and recovery help passed.
Long text wraps without horizontal overflow; Swahili uses normal page scrolling
on the phone. Showing the hint adds no status request. Scoped lint, TypeScript
and the selected English Vale checks passed with installed Node 24.22.1.
These synthetic checks do not establish native Swahili or physical-device
acceptance. Existing live accounts and the public browser were untouched.
[Source hashes, scoped patch and checks](../../../../../docs/output/.tmp/authenticator-entry-hint.sleqfn52/review.json)
retain the final evidence. The browser fixture stopped and removed its app;
superseded reports and duplicate screenshots from this hint check were removed.

### Retrying or restarting sign-in verification

`flow-store.ts` owns `challengeRetryAvailableAt`, separate from email resend
timing. A temporary native rate limit with a valid retry header sets that absolute
deadline. Both code methods refuse another native verification before it ends.
No timer submits a code. An expired or exhausted challenge clears its deadline
and remains ended; a terminal native error takes precedence over HTTP 429.
Fresh sign-in, navigation away, logout and invalidation clear the scoped wait.
Existing revision checks prevent late responses from restoring discarded state.

`flow-provider.tsx` exposes those current facts to `SignInChallengePanel`.
The existing field wrapper describes invalid-code errors and focus returns to
that field. A known wait shows one stable status message and an ordinary button
countdown. An ended attempt removes code entry and focuses the primary restart
button after the request settles. Restart uses the existing Auth navigation,
preserving the validated destination and email while requiring the password
again. It also stays within an embedded sign-in host. Unknown network outcomes
remain uncertain instead of claiming expiry or success.

The existing `flow-store`, `route-provider`, `reauthentication-dialog` and
`browser-recovery-code` selections under `pnpm test authentication-client` own
these checks. The browser run uses synthetic HTTP in EN/SW desktop and phone
views. Its 20 local invalid-code feedback samples per profile do not certify
native PostgreSQL, Neon, public-host or physical-device sign-in performance.
November 20, 2026 — All 73 store, 42 route/provider and eight dialog checks
passed. Four EN/SW desktop/phone browser profiles passed both code methods,
forced submissions during the wait, manual retry, terminal-error precedence,
keyboard restart, uncertain outcomes and the existing restricted-recovery flow.
All 80 local feedback samples succeeded; per-profile p95 was 57.2–69.6 ms.
Lint, TypeScript and selected English language checks passed. Native Swahili and
assistive-technology acceptance remain unverified. Both isolated browser hosts
and profiles closed. Redundant preimage copies and empty success logs were
removed after exact comparison; the scoped patch and unique failure evidence remain.
[Current code, checks, timings and cleanup](../../../../../docs/output/.tmp/challenge-retry-2026-11-20/review.json).

### Recovering from an interrupted Auth request

`authentication-client.ts` gives each maintained-client HTTP request a 15-second
deadline, including response-body consumption. The installed fetch library's
header-only timeout leaves a stalled body pending, so `onRequest` creates a child
abort signal and `onSuccess`/`onError` release its timer after parsing. The final
cleanup removes any remaining timers/listeners. An absolute deadline also rejects
a late response when the browser delays a timer callback.

Passkey options and verification each receive their own HTTP deadline. The device
chooser runs between them without this timer. A genuine device cancellation keeps
its existing message; an unsettled verification request stays uncertain even if
the passkey SDK labels its exception as cancellation. Interrupted requests discard
partial status/retry metadata, make no automatic retry and do not claim rollback
or completed logout. Existing store revisions and server admission remain intact.
Sign-in uses the scoped EN/SW `native.signInUnconfirmed` message; other operations
retain their existing recovery guidance. No extra API or SQL call is added.

Run from the repository root with the installed Node 24.22.1: `pnpm test
authentication-client network-recovery`. The existing `flow-store`, `route-provider`,
`reauthentication-dialog` and `browser-recovery-code` selections cover consumers.
November 20, 2026 — 132 focused checks passed, including nine installed-SDK tests
for headers/bodies, independent requests, native errors, cleanup and a simulated
60-second device chooser. Four synthetic EN/SW browser profiles (1280/360 pixels)
passed the real 15-second cutoff (15,013–15,036 ms), manual recovery, no automatic
retry/extra status reads, and passkey HTTP-failure fallback. Visual wrapping,
scoped lint/types and selected language checks passed. Whole-Web types were blocked
by concurrent Intake errors; the broad Auth default had ten existing portable-mail
fixture import failures. Neither result is reported as green. Public/Neon p95,
physical-device, native Swahili and assistive-technology acceptance are unverified.
The owned browser/profile/temporary app closed; duplicate preimage and empty success
logs were removed after comparison. [Scoped patch, inputs, checks and cleanup](../../../../../docs/output/.tmp/auth-network-recovery-2026-11-20/review.json).

### Follow a sign-in through the code

`server.ts` composes the maintained library with the transaction/guard modules.
It builds one lazy server instance. There is no separate authentication service,
Redis cache or second password system.

1. `session-references.ts` observes native session creation through its existing
   adapter wrapper. A full password/passkey sign-in creates a new `signInId`.
   Password sign-in that needs MFA discards its provisional session; completing
   the genuine pending challenge creates the actual new session/group.
2. The native session, retained reference and `sign_in_policy` row are saved in
   one transaction. A failure saving either metadata record rolls back the native
   session too. The browser cannot receive a valid untracked session from this
   wrapper.
3. `sign-in-policy.ts` stores the group's original sign-in time, absolute expiry,
   last accepted foreground activity, optional lock time and revision UUID.
   PostgreSQL supplies the clock. All deadlines are finite and the absolute
   window cannot exceed eight hours. Polling or replacing a cookie does not
   create another window.
4. Initial TOTP enrollment rotates the native session. The replacement must find
   its signed parent's retained reference **and policy row**; it inherits their
   group and deadlines without changing activity, lock or revision. A missing
   parent policy is an error, not permission to start another eight hours.

The retained reference's `retainUntil` is cleanup/retry metadata. It never
extends the native session or policy deadline and cannot authenticate a request.

### What verified factor proof means

`factor-evidence.ts` writes a method/time/binding tuple only after the maintained
verifier succeeds. It uses the caller's transaction and a post-verification
PostgreSQL clock reading, so Node/Neon clock differences cannot manufacture a
freshness window.

| Method | Binding saved with the verification time |
| --- | --- |
| TOTP | Exact current `user.authenticatorVersion` |
| Recovery code | Exact authenticator version **and** current recovery-batch version |
| Passkey | Exact credential row ID that produced the verified assertion |

These are private, server-owned session fields: `input:false`, `returned:false`.
The database constraint requires the appropriate tuple and forbids mixing the
methods' bindings. Explicit `IS NOT NULL` checks prevent SQL's unknown/null result
from accidentally satisfying a malformed binding.

The tuple is written together. If a later proof is already present, all parts of
that later tuple remain together; an older completion cannot overwrite only its
method while leaving its generation behind. Only the safe method/time fields are
copied into the native response object. Private binding IDs remain in PostgreSQL.

The generic after hook no longer attempts a second proof write on a default
connection. It checks that the appropriate native wrapper already recorded proof.
An unexpected successful unguarded path aborts rather than publishing success
without committed evidence.

### TOTP and recovery boundaries

`authenticator.ts` keeps the existing user-row transaction around native first
enrollment, pending sign-in verification and pending cancellation. Genuine
pending sign-in challenges retain the maintained library's attempt budget and
failure-counter behavior.

The native library also offers an authenticated-session verification branch.
That branch is not our selected unlock/step-up contract. A verified established
session calling either TOTP or recovery verification receives
`FRESH_SIGN_IN_REQUIRED` before the native verification runs. Full maintained
sign-in is the selected reauthentication path; a browser flag or valid old session
does not clear its group's lock.

#### Recovery-code acknowledgement

The existing acknowledgement POST writes or confirms the current batch with the
account and native session locked. It projects setup eligibility in the same
write or idempotent read, then returns the account ID, session ID and batch ID
after commit. The browser accepts that receipt only for the same live flow and
clears the displayed codes before moving to optional passkey setup. Missing,
uncertain and mismatched responses use one status read and require the same
account, session and acknowledged batch. Protected routes still check admission
on the server.

From the repository root, run `pnpm test authentication-client
browser-acknowledgement` with Chromium installed. Use `--baseline` only against
the pinned pre-change source. The November 16 comparison used `6982dcb` and
the five-file Auth candidate. Both arms used the same browser fixture, 100 ms
of synthetic delay per acknowledgement or status response and 20 measured
attempts per profile after two warmups. The clock starts at Save and ends at a
usable optional passkey step. Both profiles had zero failures.

| Profile | Baseline p50 / p95 / max | Candidate p50 / p95 / max |
| --- | ---: | ---: |
| EN desktop, 1280 × 900 | 258 / 275 / 281 ms | 158 / 184 / 184 ms |
| SW phone, 390 × 844 | 258 / 271 / 273 ms | 156 / 175 / 176 ms |

The confirmed path went from one POST plus one status GET to one POST. Legacy,
wrong-session and lost responses each used exactly one status GET in both
languages. The separate native comparison ran 20 warm samples per arm after
three warmups with the restricted runtime login on disposable PostgreSQL 17.11.
Counting driver statements, POST plus GET used 7 + 8 and the receipt POST
used 7. Handler p50 / p95 / max through the response JSON went from
4.537 / 6.665 / 9.388 ms to 2.903 / 4.087 / 8.396 ms. These results cover isolated
Chromium and Unix-socket PostgreSQL.

On November 16 the existing ngrok app and Ohio Neon development branch passed
the warm 2.0 s p95 target for both paths in both browser profiles. Each row has
20 timed saves after two warmups and zero timed failures. The browser timed
form submit through the enabled optional passkey control.

| Hosted Chromium profile | Path | p50 / p95 / max |
| --- | --- | ---: |
| EN desktop, 1280 × 900 | Receipt POST | 0.737 / 0.768 / 0.807 s |
| EN desktop, 1280 × 900 | POST and fallback GET | 1.431 / 1.542 / 1.802 s |
| SW phone viewport, 390 × 844 | Receipt POST | 0.751 / 1.115 / 1.214 s |
| SW phone viewport, 390 × 844 | POST and fallback GET | 1.410 / 1.609 / 2.471 s |

The test reset only the disposable account's acknowledgement outside the timer
and replayed that account's native batch in Chrome after a regeneration quota
paused the initial warmup. Measured POST and GET requests used the live tunnel
and branch. The fallback withheld the receipt in Chrome after the real save.
An earlier form preparation timeout was excluded. The final run had zero
preparation retries or browser exceptions. All benchmark accounts were removed
and the temporary Chrome driver was cleaned up after retaining the
[hosted timing receipt](../../../../../docs/output/.tmp/authentication/recovery-code-acknowledgement-ngrok-2026-11-16.json).

The `onboarding-server`, `recovery-codes` and `session` selections passed
21, 38 and 22 native cases. They verify commit visibility and rollback,
withhold a completion receipt when setup is incomplete or the session expires,
and preserve exact-batch, revocation and lock-wait checks. The `flow-store`
selection also tests a stale refresh and an acknowledgement returned after an
account switch.

#### Restricted recovery-code sign-in

Routed Auth uses the factor method from the server's existing onboarding status
read. A valid recovery code shows the restricted result on localized `/sign-in`,
including after reload. Auth sends the existing fact-free session-change hint and
keeps the validated return destination for a later full sign-in. The result
offers the existing localized Support link and **Sign in another way**, which
uses confirmed logout before reopening normal sign-in. An uncertain logout
offers a retry. Server resource and factor-change rules are unchanged.

The routed challenge shows the access limit before a user submits a one-use
code. The recovery input describes both that limit and the existing single-use
hint. **Verify recovery code** submits the code. **Back to sign in** preserves
the validated destination, and **Get support** opens the fixed localized public
route with no Auth query parameters. The routed host supplies this help entry.

Run `pnpm test authentication-client browser-recovery-code` with local Chrome
from the repository root for the EN/SW browser regression. It uses isolated
loopback Auth, synthetic HTTP replies and inert destinations. On November 13,
English at 1280×900 and Swahili at 360×760 passed guidance placement, the
input description, return navigation and localized Support. At 360×760 the
submit button fits on screen and Support sits below the fold. Switching methods
or leaving the form sent zero verification requests. Invalid and spent codes
were rejected, a valid code opened the restricted result, and TOTP reached the
test dashboard with one verification request and zero extra status reads.
All 321 offline checks passed on the isolated commit candidate. The earlier
working-copy run passed 328 offline checks and 105 disposable PostgreSQL checks
across `challenges`, `recovery-codes` and `passkeys`.

Run `pnpm test authentication-client route-provider` and `pnpm --filter
@jambo-finance/web test:auth` with `challenges`, `recovery-codes`, `passkeys`,
or `logout` from the repository root. For the November 13 restricted result
checkpoint, 327 offline Auth checks and 145 native checks passed across those
four disposable PostgreSQL suites.
Native checks cover spent-code replay, exact proof, resource denial and
confirmed revocation. Isolated Chromium ran the real Auth UI with synthetic HTTP
in English at 1280×900 and Swahili at 360×760. Both passed reload, fresh tab,
localized Support, failed logout and retry, and full TOTP sign-in. A virtual
passkey also passed in English. Both full-sign-in paths used their existing
receipt without an extra status read. TypeScript, scoped lint and selected
English Vale passed. Independent native Swahili review remains pending.

`getTOTPURI` is allowed only for a consistently **pending, unverified** enrollment
after its native password check. An active authenticator's URI is never disclosed
through this endpoint. Otherwise password plus a recovery code could retrieve the
active secret and falsely present the resulting TOTP as independent possession.
Active removal remains blocked by the earlier replacement policy.

Replacing a recovery-code batch requires a current, unlocked session and
authenticator or user-verified passkey proof from the last five minutes.
`recovery-code-regeneration.ts` checks the exact session and proof under the
user lock before Better Auth validates the password and writes the new batch.
It repeats the check before commit. A verified account that lost an
unacknowledged batch can use this operation, while protected resources still
require acknowledgement of the current batch. The existing response hook
returns the committed version with the codes and marks the response no-store.

The server-only authenticator replacement service stages an encrypted TOTP
candidate in the existing verification table. The attempt belongs to the
initiating session and active authenticator version. It expires at the first
applicable proof or session deadline and accepts at most five incorrect codes.
The service checks the current password and recent authenticator or passkey
proof at start. Successful confirmation verifies the candidate, installs it,
advances the authenticator version and revokes all native sessions in one
transaction. The recovery batch and registered passkeys carry over. This
service is exercised in the disposable fixture and has no mounted route.

#### Manual recovery after losing every sign-in method

November 14 design proposal for [Q-011](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#152-open-decisions-required-to-finalize-implementation).
The owner selected manual review with access kept closed for the claimant.
Existing password reset preserves factors. Existing authenticator replacement
requires strong proof from a current session. Manual recovery needs its own
approved ownership and enrollment rules.

1. **Request.** Sign-in and the routed challenge use the existing fixed,
   localized General Support entry. A signed-out email code proves access to
   one ticket. An alternate reachable inbox can receive Support replies. Opening
   a ticket neither confirms an account exists nor changes sessions or factors.
   Support can triage and escalate. It should keep credentials, tax records and
   identity documents out of the ticket. [Support boundary](../general-support/README.md#identity-and-authority).
2. **Review.** Start with clients. A designated Admin needs a dedicated recovery
   grant, a current session and recent passkey or password plus authenticator
   proof. The request must be bound to the exact original account through an
   approved, independently verified ownership process. An inbox, ticket proof,
   tax answers or self-supplied documents alone are insufficient. An unresolved
   proof or handoff channel leaves the request pending. Prohibit self-approval.
   For any future privileged-target rollout, require two distinct authorized
   approvers other than the target. Keep that lane held if staffing cannot meet
   the rule. The private review belongs in Staff Workspace account administration
   with a permission-checked entry from an escalated ticket.
3. **Authorize and enroll.** On final approval, bind the decision and one-use,
   expiring setup handoff to the exact account and review revision. Use an
   approved channel verified through that recovery review. In one transaction,
   put the account into recovery setup, retire existing sessions, factors and
   stale sign-in/reset challenges, and record the audit and durable delivery
   intent. Recheck current reviewer permission, proof and approval revision on
   the writer connection after lock waits. Notify previously verified contacts
   with a way to report an unwanted recovery. The notice carries no setup link.
   Keep approval and provider delivery status distinct. The restricted
   setup flow lets the owner set a new password, verify a new authenticator and
   acknowledge the exact new batch of recovery codes. A fresh normal sign-in is
   required for protected access. Roles, identity and business records stay
   bound to the same account. [NIST recovery guidance](https://pages.nist.gov/800-63-4/sp800-63b/events/#account-recovery).

**Selected entry.** Normal routed sign-in groups **Forgot your password?**,
**Create an account**, and **Get help signing in** under the primary actions.
The row wraps by the Auth panel's width and stacks in narrow panels. The
dedicated `/{locale}/get-help-signing-in` page uses its own EN/SW catalog and
metadata. It keeps the existing shell and ingress policy without mounting
the onboarding flow. Its links use fixed localized `/support` and `/sign-in`
destinations. The in-progress challenge and restricted recovery result retain
their direct Support links.

November 14 comparison of the direct, inline and dedicated early designs:
Chromium passed English desktop at 1024 px and
Swahili at 390 px in light mode and 320 px in dark mode. The cases exercised
disclosure keyboard activation, the Support and pending-request previews,
the Admin evidence/second-approval gates and Escape focus return. Outfit loaded
and Vale had zero findings on the scoped English strings. Swahili product
wording still needs qualified review before release.

The follow-up inline study uses the routed sign-in UI in the isolated Auth
fixture. It replaces only the Support row below **Create an account**. The
collapsed disclosure opens to the help text and the existing localized link.
Chromium preserved action order and form width at 1440, 390 and 360 px. The
desktop fits in 960 px. The 390 px phone page grows from 887 to 1010 px when
opened, with page scrolling only. Keyboard opening makes no additional Auth
request. English Vale passed. [Desktop preview](../../../../../docs/output/authentication-inline-recovery-2026-11-14/desktop-expanded.png) ·
[Phone preview](../../../../../docs/output/authentication-inline-recovery-2026-11-14/phone-expanded.png).

**Open before enabling resets.** Approve the account-bound ownership evidence,
who may validate it and which channel may deliver setup if the old inbox is
lost. Confirm the authorized reviewers, independent privileged coverage and
who handles contested notices. Without an approved method for an account,
keep Support available and leave credential recovery unavailable.

**Acceptance.** Use `pnpm test authentication-client browser-sign-in-help`
from the repository root with installed dependencies and local Chromium. It
checks localized help navigation and metadata, panel-level layout and keyboard
order, and zero Auth requests during help. Use the existing `browser-recovery-code`
check for the challenge and restricted result. On November 14, the implemented
page and sign-in row passed EN/SW desktop at 1440 px, EN phone at 390 px and SW
phone at 360 px. Both desktops used a single row on each page. Both phones
stacked the three sign-in links, and the explainer linked side by side in EN
and wrapped in SW. Each sign-in visit used one Auth status read. The explainer
made zero Auth requests. The full mounted Next.js page also rendered both
locales at the admitted origin and returned a private no-store 404 for an
unconfigured origin. Native-language acceptance of the new SW copy is pending.

Before enabling resets, use disposable PostgreSQL to check no mutation at
intake, revoked/stale reviewers, self-approval, privileged dual control,
concurrent decisions, expiry/replay and stale sessions, factors and reset
links. Test rollback, exact-account redemption, delivery retry and controlled
reissue that makes the previous handoff unusable. Verify exact new recovery-code
acknowledgement and access denial until a fresh full sign-in. Keep the existing
named Auth menu and use the owning Support/Staff suites for their integration.

### Why passkeys have a transaction wrapper

`passkey-operations.ts` calls the maintained endpoints; it does not implement
WebAuthn signature or biometric verification.

For native passkey sign-in it first discovers the candidate credential owner,
then locks that user and rereads/locks the exact credential row. The initial lookup
only chooses lock ownership. It is not final identity or authority. Native
challenge consumption, UV/signature checks, counter update, session/reference/
policy creation and exact-key proof then share the same transaction. Failure
rolls them all back and withholds staged session cookies.

The saved wrapper uses Better Auth's `parseSessionOutput`/`parseUserOutput` on the
native success result. The pinned plugin returns internal objects directly;
normalizing them respects `returned:false` instead of accidentally publishing the
new proof bindings or the existing private authenticator generation.

### Native sign-in timing — November 13

`factor-evidence.ts` reads PostgreSQL time, current generations and the bounded
exact-one-verified-factor check in one statement after TOTP or recovery-code
verification. The proof write still checks the exact session and fresh expiry.
For a newly created passkey session, the proof write reads the clock from a
single-row subquery. Both paths preserve newer proof and native rollback.

| Warm flow through onboarding status | Median before → after | Sample p95 before → after | SQL statements before → after |
| --- | ---: | ---: | ---: |
| Password then TOTP | 6.592 s → 6.370 s | 7.301 s → 6.792 s | 76 → 74 |
| Passkey options then verification | 3.039 s → 3.034 s | 4.482 s → 3.451 s | 36 → 35 |
| TOTP verification alone | 3.332 s → 3.176 s | 4.048 s → 3.570 s | 39 → 37 |
| Passkey verification alone | 2.009 s → 1.957 s | 2.813 s → 2.342 s | 24 → 23 |

Base `8483f4d` and the factor-evidence candidate (SHA-256 prefix `166bd8f4d06b`)
ran on the same development
Neon branch and restricted pooled role, in sequential runs against two fresh
scratch databases with the same migrations and grants. Each variant used two
warmups and twelve measured trials per method. The original app pool and native
handler ran in process with captured email and a software passkey. Timings
exclude browser navigation, hardware prompts and compute wake. The sample p95
is the slowest of twelve. Median password verification was 82 ms and warm pool
checkout was under 1 ms per flow. Password, TOTP and status still use 28, 37
and 9 statements. The trace measures client-side SQL elapsed time. It did not
separately attribute live lock waits. Both scratch databases
were dropped and their absence verified. Retained development records were
outside the fixture.

The follow-up uses two read-only challenge lookups. The first finds the account
for the lock. The second runs under that lock and checks a single exact row,
the current authenticator version, finite expiry and exact verified factor in
one statement. Better Auth still verifies the code, counts failures, consumes
the challenge and runs its native cleanup. The guard reads use the configured
plain PostgreSQL identifiers without invoking that cleanup.

Fresh sessions insert the sign-in policy and session reference in one statement
using the returned policy ID. Better Auth still writes the native session. A
missing reference insert rolls the transaction or savepoint back. Rotation
keeps its parent checks and existing policy. The onboarding status query now
checks expiry while reading setup facts after the session lock. Its final
expiry check still runs separately before returning those facts.

The local native statement counter compares `bca50cc` to the combined patch,
including the earlier proof and challenge work. Both runs use the same
disposable PostgreSQL fixture with rate limiting disabled by the fixture.

| Native request | Baseline → combined |
| --- | ---: |
| Password submission | 26 → 25 |
| TOTP verification | 37 → 29 |
| Passkey options | 1 → 1 |
| Passkey verification | 22 → 20 |
| Onboarding status | One fewer statement in the transaction |

The combined patch passed 167 native checks, 19 onboarding fixture tests,
22 session-reference checks, 314 offline Auth checks, TypeScript and scoped
lint. The private local fixtures and source copies were removed after verification.

#### Combined queries on Neon — November 13

Both variants used base `bca50cc` and the previously measured factor-evidence
change. The candidate added only the five Auth files for the challenge, session
metadata and status combinations. The real app pool and native Better Auth
handlers used two disposable databases on the same existing Neon branch, with
identical migrations and restricted grants. Native database rate limiting was
enabled. Both databases were dropped and their absence verified.

| Request or flow | Median before → after | Sample p95 before → after | SQL before → after |
| --- | ---: | ---: | ---: |
| Password + TOTP through status | 6.343 s → 5.738 s | 6.799 s → 6.256 s | 74 → 66 |
| Password | 2.437 s → 2.370 s | 2.713 s → 2.527 s | 28 → 27 |
| TOTP verification | 3.130 s → 2.639 s | 3.382 s → 2.974 s | 37 → 31 |
| Passkey through status | 2.977 s → 2.799 s | 3.187 s → 3.015 s | 35 → 33 |
| Passkey options | 0.253 s → 0.251 s | 0.431 s → 0.262 s | 3 → 3 |
| Passkey verification | 1.919 s → 1.833 s | 2.059 s → 2.032 s | 23 → 22 |
| Status after TOTP | 0.747 s → 0.668 s | 0.982 s → 0.872 s | 9 → 8 |
| Status after passkey | 0.761 s → 0.671 s | 0.938 s → 0.874 s | 9 → 8 |

Node 26.13.0, two warmups and 12 measured trials per method and variant.
Sample p95 is the slowest observation. Passkeys came in below three seconds
in 7/12 before and 11/12 after. Password + TOTP had 0/12 in both. Candidate
median SQL elapsed time was 5.618 s for password + TOTP and 2.783 s for
passkeys. Pool checkout was under 1 ms in both medians. Timings include native
request work and status through in-process dispatch. Browser navigation,
physical device interaction and Neon wake were outside the measurement.

#### Better Auth Drizzle joins — November 13

The database factory supplies the existing Auth schema to Drizzle on the same
pg pool. The existing transaction type still derives from that factory, so
joined reads use the active Drizzle transaction without a cast or another
connection. Better Auth enables native joins when the user, account and session
query models are available. Injected schema-less fixtures retain separate reads.
In the native race fixture, which disables its limiter, password submission
uses 22 statements, TOTP 29, passkey options one, passkey verification 20 and
status seven. The regression checks both factor paths and caps each query count.

The warm Neon comparison used the preceding combined-query implementation as
the baseline. Both variants ran against temporary databases on the existing
development branch, with the runtime role, native rate limits, and two warmups
plus 12 timed trials per method and variant on Node 26.13.0. The timings include
the final Auth status read. They exclude browser navigation, the physical
passkey prompt and Neon wake. Both temporary databases were dropped and their
absence was verified.

| Path | Median before → after | Slowest before → after | SQL statements before → after |
| --- | ---: | ---: | ---: |
| Password + TOTP through status | 5.651 s → 5.453 s | 5.824 s → 5.772 s | 66 → 62 |
| Password | 2.343 s → 2.096 s | 2.540 s → 2.589 s | 27 → 24 |
| TOTP verification | 2.589 s → 2.621 s | 2.798 s → 2.827 s | 31 → 31 |
| Passkey through status | 2.767 s → 2.689 s | 2.989 s → 3.181 s | 33 → 32 |
| Status after TOTP | 0.666 s → 0.583 s | 0.690 s → 0.749 s | 8 → 7 |
| Status after passkey | 0.670 s → 0.588 s | 0.680 s → 0.831 s | 8 → 7 |

Passkey options and verification stayed at three and 22 statements respectively.
Passkeys were under three seconds in 12/12 baseline and 11/12 candidate trials.
Password + TOTP was under three seconds in 0/12 trials in each variant. Warm pool
checkout medians were below 0.5 ms. The 31 statements in TOTP verification
remain the largest batch of database calls in sign-in.

Use `pnpm test authentication-client` for offline Auth checks and
`pnpm --filter @jambo-finance/web test:auth challenges` or `test:auth passkeys`
for the query-budget and native proof regressions. The ten disposable native
sections passed 257 checks, the offline suite passed 314, and the focused
onboarding and session-reference runs passed. The earlier isolated Auth browser
modal run passed seven checks. Next.js type generation, TypeScript and scoped
lint passed. Temporary fixtures and timing output were removed after recording
these results.

#### Sign-in round-trip budget — November 13

The targets are at most 2 s for each password and TOTP step, 3 s for the
combined password/TOTP flow and 1.5 s for passkey sign-in. Use the full Auth
flow through status for comparison and report the slowest sample. Time the
browser/device interaction separately. On the same Neon development endpoint,
eight independent parameterized reads on one warm TLS connection took
667 ms median and 688 ms maximum sequentially, versus 86 ms median and 90 ms
maximum when pipelined. Eight measured batches per mode followed two warmups.
This measured transport on independent reads; it made no sign-in changes.

The dedicated Auth pages opt into an `onboardingStatus` receipt on successful
pending TOTP or passkey sign-in. The proof transaction projects setup status
for the exact new session after saving evidence, and publishes it after commit.
The client checks factor and native identity, plus the native session ID on
passkey, before publishing the status. It uses the existing status read for
missing or invalid receipts. Embedded and explicit reauthentication flows
keep their existing reads. Resource admission still owns its own authorization.

Challenge ownership discovery takes the user lock in one statement. A fresh
read after any wait supplies exact native factor and challenge rows. Consumption
uses one `DELETE … RETURNING` with the latest matching row and PostgreSQL expiry.
Better Auth still verifies TOTP and WebAuthn, enforces attempt and account budgets,
and creates the session and cookies. Fresh session creation reuses the account
lock and its database time, retaining its savepoint and the separate rotation
checks. Better Auth selects rate-limit IP/path keys and quotas. Its custom
storage uses one atomic UPSERT on admission, preserves the deadline on denial,
and schedules bounded expiry cleanup outside the response. The existing grants
and schema suffice.

| Warm path | SQL baseline → final | Median baseline → final | Slowest baseline → final |
| --- | ---: | ---: | ---: |
| Password + TOTP through status | 62 → 33 | 5.314 s → 2.827 s | 5.428 s → 2.951 s |
| Password | 24 → 18 | 2.102 s → 1.579 s | 1.656 s final |
| TOTP | 31 → 15 | 2.615 s → 1.248 s | 1.353 s final |
| Passkey through status | 32 → 15 | 2.704 s → 1.256 s | 2.779 s → 1.277 s |

Before combining the session clock and rate limiter, the intermediate
candidate used 37 and 18 statements, with medians of 3.169 and 1.519 s and
maxima of 3.228 and 1.601 s. The final candidate passed both ceilings in all
12 trials. Each variant ran two warmups and 12 timed trials per factor,
alternating flows on the same existing Neon development endpoint with TLS,
the restricted runtime role, native rate rules, Better Auth 1.7.19, and Node
26.13.0. The in-process handlers used signed cookies, synthetic TOTP, and a
software passkey. All final receipts matched separate signed-cookie status
reads after timing. The benchmark excludes browser and tunnel transport,
physical device interaction, Neon wake, and simultaneous-flow load.

The maintained native test selection passed 261 PostgreSQL checks, including
password reset overlap, replay, failed commit without a cookie or receipt,
passkey removal, revocation, and concurrent database quota admission. Offline
Auth passed 322 checks and the session-reference section passed 22. Next type
generation, full isolated web TypeScript and scoped lint passed. The TypeScript
run used fresh Mail declarations from the isolated copy. Owned Neon databases
and local fixtures were removed after verifying cleanup.
The scoped commit candidate was checked separately from the composed timing
tree. It passed 259 native PostgreSQL checks, 315 offline Auth checks, 22
session-reference checks, 19 onboarding checks, Next.js type generation, web
TypeScript and scoped lint. The isolated fixtures were removed.

[Neon latency guidance](https://neon.com/blog/how-to-minimise-the-impact-of-database-latency) ·
[Better Auth adapter contract](https://better-auth.com/docs/guides/create-a-db-adapter#consumeone-method) ·
[Better Auth rate limiting](https://better-auth.com/docs/concepts/rate-limit) ·
[PostgreSQL transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html).

#### Exact-session admission and warm browser timing — November 15

`recheckCurrentSession` now sends one query instead of two. The inner
materialized query takes `FOR SHARE OF session` using the same private
session ID, user ID and token. The outer scan reads `clock_timestamp()` only
after it receives that locked row. Native identity resolution still happens
before the caller transaction. Callers still take the user lock first and
recheck retained sign-in, policy and expiry after later waits and before
returning or committing protected work. A copied binding is rejected before
database access. This change needs no migration or dependency.

Run `pnpm test authentication-client resource-policy` for the restricted
PostgreSQL suite. The lock-order assertion now verifies one initial native
lock/expiry statement and a separate later clock check. The independent
locker holds the native session until expiry, replaces its token, or revokes
it. Each case must fail with 401 before the policy lock. The pinned candidate
passed all 43 policy, 19 onboarding, 37 native passkey, 38 native recovery-code
and 323 offline Auth checks, Next route type generation, Web TypeScript and
scoped lint. The existing recovery-code Chrome section passed in both
languages and removed its temporary Chrome profile.

For the browser comparison, both private source variants used `054aa65`, with
only the candidate's session guard changed in application code. The connected
disposable fixture reused the routed Auth provider, native handler and
restricted runtime role.
The test bridge forwarded the existing receipt header and the destination
exposed its control after the real own-account admission check. Both arms
used the same fixture-only snapshot for the pending Case mail constraints,
PostgreSQL 17.11, Node 26.13.0 and Chrome 158 at 1440 × 900 in English.
Two warmups preceded 20 timed attempts per path. Delay between groups
preserved native quotas outside the stopwatch. The password clock ended at
the enabled control on the challenge route. The factor clocks ended at the
authorized destination control. The combined clock adds the two measured
actions, with user dwell omitted. Chrome used a virtual verified passkey.

| Warm Chrome action | Baseline p50 / p95 / max, ms | Candidate p50 / p95 / max, ms |
| --- | ---: | ---: |
| Password submit to challenge | 247 / 337 / 371 | 175 / 246 / 282 |
| TOTP submit to authorized control | 108 / 202 / 204 | 77 / 145 / 168 |
| Passkey click to authorized control | 193 / 455 / 653 | 121 / 188 / 188 |
| Combined password and TOTP actions | 395 / 490 / 492 | 256 / 378 / 414 |

Both arms had zero failures. Each returned 20 TOTP and 20 passkey receipts
with zero follow-up requests to `/api/onboarding/status`. The p95 inside the
loopback bridge was 204 → 139 ms for `POST /api/auth/sign-in/email`, 30 → 20 ms
for TOTP verification, 10 → 6 ms for passkey options, 33 → 25 ms for passkey
verification, and 32 → 21 ms for the destination's admission read (40 samples
per arm). Chrome's admission response p95 was 75 → 54 ms. The query-count
test establishes one saved SQL round trip per guard invocation. The local
sign-in handler variances also reflect test host load.

The single fresh signup pass in each arm exercised captured verification,
authenticator setup, recovery-code acknowledgement and passkey enrollment.
It included first-route compilation. Neon/browser transport, mobile and
warm setup/recovery timing remain open. Both temporary hosts and their
restricted databases closed and reported cleanup. The isolated source copies,
temporary test driver and raw trial output were removed after recording these
results. The test used only synthetic data and captured mail.

[PostgreSQL materialization](https://www.postgresql.org/docs/17/queries-with.html#QUERIES-WITH-CTE-MATERIALIZATION) ·
[PostgreSQL row-lock behavior](https://www.postgresql.org/docs/17/transaction-iso.html#XACT-READ-COMMITTED).

### Passkey enrollment and management

Registration options and registration verification both require current resource
admission. `server.ts` lazily imports `passkey-enrollment-access.ts`, which resolves
the supported current-session binding before the transaction. Under the user lock,
its callback selects account timing, rechecks resource access, and requires both
the original sign-in group and verified factor to be at most five minutes old.
This credential-add rule has its own constant; founder-export freshness grants no
credential permission. Rotation and activity never reset the original clock.
The callback runs again after native work, so expiry across a wait rolls back a
credential write. A recovery-restricted session cannot create a passkey and use it
to launder itself into stronger access, even with an older registration challenge.

Settings enrollment also supplies the displayed user/session assertion through
`x-jambo-finance-enrollment-user` and `x-jambo-finance-enrollment-session`. Both
must match the supported native binding before options/verification work and in
the transaction callback. A mismatch returns401 `SESSION_CHANGED`; malformed
partial/empty/oversized pairs return400 `INVALID_PASSKEY_ENROLLMENT`. These IDs
never authenticate a request. Headerless onboarding retains its existing guarded
behavior, while a partial settings assertion cannot silently drop that intent.
The maintained client receives these as operation-scoped global fetch headers:
the pinned passkey plugin omits per-call headers from its options GET.

`FRESH_SIGN_IN_REQUIRED` asks the settings host to start full maintained sign-in.
Merely opening an ordinary sign-in route can resume an existing complete session
and is insufficient. The host retains the expected original account in memory,
discards that intent if reauthentication changes accounts, and asks for another
explicit enrollment action after authoritative account reload. Credential secrets,
codes and proof never belong in persisted browser state.

Passkey rename and deletion use the same user-first authorization order and
five-minute full-sign-in requirement, lock the exact owned target and recheck
after the target wait. Both also check completion after maintained native work.
For deletion, only invalidation of proof from that exact intentionally removed
current key is tolerated. Expiry, lock, setup or other factor changes still roll
the write back. A closure-private transaction marker requires the successful
full precheck on the same transaction before that completion exception can run.
After successful current-key removal, subsequent protected requests reject its
missing proof; Account conceals and reconciles the actual session status.

Account Security uses ordinary resource routes: GET `/api/account/passkeys`, and
PATCH/DELETE `/api/account/passkeys/[passkeyId]`. `passkey-management-handler.ts`
validates bounded transport, including actual zero-byte DELETE streams.
`passkey-management.ts` lists only owned row IDs, names and creation dates.
Writes call the maintained in-process HTTP handler so database-backed native
quotas remain active; public native list/update/delete routes stay closed.
The browser validates exact viewer-bound receipts, keeps its Zustand store in
memory and requires an explicit authoritative read after an uncertain write.
An opted-in DELETE can return the deleted WebAuthn credential ID and RP ID
with the confirmed receipt. The native wrapper captures the ID from the same
locked ownership read and releases it after commit. The browser uses it once
for `signalUnknownCredential`, outside the removal confirmation and without
another HTTP request or SQL query. Apple platforms skip the signal while the
[cross-account Apple Passwords report](https://bugs.webkit.org/show_bug.cgi?id=322267)
is open. Other platforms require a secure context and support for the API.
Account Security explains how to remove an entry that still appears in the
password manager. Sign-in gives the same guidance after the server rejects an
unrecognized passkey, while keeping another device and password plus authenticator
available. Server revocation applies on every platform.
The November 13 copy follow-up passed the named `authentication-client`,
`account home` and `account passkey-management` runs (314, 74 and 20 checks)
in a disposable source snapshot. The focused lint and both English Vale checks
passed. Those checks do not establish native password-manager cleanup.
The optional `passkeyManagement` runtime profile describes name-update/delete
rights but its renderer does not apply them. The separate November9 owner-selected
`scripts/passkey-permissions.mjs` activation has now granted and verified those
two rights for the existing development runtime login. Retained-device acceptance
remains separate; no saved key was changed by that activation.

### Current session facts versus resource access

`current-session.ts` resolves native cookies through the supported session API
before a caller transaction. Its private WeakMap binding prevents a forged or
copied account/session object from authenticating a request. The caller locks
users in stable order, then `recheckCurrentSession` locks/rechecks that exact
session on the caller's connection. It does not itself grant MFA or case access.

`session-access.ts` adds current setup and factor binding, recovery restriction,
server-held idle/manual lock, absolute expiry and optional founder-export
freshness. Call it again after later domain-lock waits. A five-minute verified
factor is required for founder originals, alongside separately checked current
export permission; it is not a five-minute freshness prompt for every reply.

Foreground activity and Lock now use the group/revision contract. Their SQL uses
one materialized PostgreSQL clock for the predicate and saved timestamp, avoiding
an expiry boundary between two separate clock reads. Browser timestamps and
roles are not accepted as authority. Background polling/autosave does not call the
activity writer.

### Reading migration0008

The draft creates `sign_in_policy`, adds the three private proof bindings and
installs their consistency constraint. Before that stricter constraint it clears
legacy method/time proof. Old proof has no reliable generation/key provenance,
so the migration does not guess it. It also does not manufacture policy/activity
windows for old sessions: a full sign-in is required.

Run the target-specific preflight, permissions and cutover only after selecting
that rollout. Generating SQL, disposable-database tests and a passing build do
not apply it to an existing local database or Neon.

### Debug from the failing boundary

| Symptom | Inspect first |
| --- | --- |
| Correct credentials return a pending challenge | Native two-factor flow; no authenticated session exists yet |
| Parent rotation fails | Signed parent, retained reference and existing policy on the same transaction |
| Completed setup still cannot open a case | Current factor binding, recovery/idle state, then current staff/case permission |
| Passkey works cryptographically but access is denied | Bound key ownership/current existence and current setup/lock policy |
| A TOTP request returns fresh-sign-in required | Established-session verification is intentionally blocked; start full sign-in |
| Active QR/secret retrieval is denied | Pending-only URI guard; active-secret disclosure is intentionally unavailable |
| Lock/Keep working request conflicts | Current sign-in group/revision; an older tab must reread before acting |
| Internal driver details appear | Sanitization boundary before native logging; never expose SQL/parameters/tokens |

The maintained tests separate native ceremonies from synthetic status fixtures.
Native passkey tests include valid UV packets, exact key proof, recovery guards,
proof-write rollback and independently observed authentication/removal waits.
Offline reference tests simulate rollback/creation contracts; they do not prove
PostgreSQL concurrency. Final aggregate/browser results and remaining production
gates belong in the current learning checkpoint, not in an undated claim here.

The policy/status/activity functions accept a server-selected admin/staff/client
value or trusted selector callback. Their default selects current application
timing under the user lock: 30 minutes for founders/Workspace Admins, five for
ordinary Staff and fifteen for clients, with the selected warning and eight-hour maximum. Timing is
separate from admission; neither a selector argument nor a status DTO grants a role.

`own-account.ts` supplies the safe own-account projection and session services.
`account-session-policy.ts` delegates to the canonical application selector.
Retained Staff/membership presence keeps stricter timing after revocation; Admin
timing requires current authority plus controlled provenance. Schema0009 and the
existing runtime SELECT rights remain mandatory; missing setup fails closed.

#### Account initial admission query batching — November 20

The exact `selectAccountSessionPolicy` compatibility
entry and canonical `selectApplicationSessionPolicy` reference select this path
in `lockResourceSessionAccess`. The read-batching implementation retains the caller's
user lock as a separate first statement. Its next statement uses the owning
native-session query to lock and check the exact session before a dependent
policy/facts projection can lock `sign_in_policy`. A materialized clock follows
the policy lock. Every native expiry/factor fact comes from the actual locked
native row, including an updated row returned after a lock wait; it is not
re-read from the statement's older ordinary session snapshot. User waits precede
this statement's snapshot. A single statement is not treated as a new snapshot
after any later wait. Native expiry is compared at PostgreSQL
precision and keeps the existing 401 denial. Passkeys still lock the exact owned
credential and read a fresh current-session clock afterward.

The shared fact selection is serialized inside this one query; the installed
timestamp decoder restores its six date fields. `initialStatus` is a distinct
immediate result consumed by `lockDashboardSessionAccess`. A selected reader may
also use an active/warning result with no denial only at its first callback point,
before membership work or any await; all other results still use
`assertCurrent`. It never replaces later `readStatus` or `assertCurrent`: every
post-wait call checks the exact token, retained sign-in and time anew. Custom
selectors, wrappers and strings keep their existing order and acquire no eager
clock. This dispatch also serves existing canonical-selector consumers such as
General Support ticket writes; their mutations and later assertions are unchanged.
The Account heartbeat retains its separate dispatch and stronger policy lock.
The same guard's `lockAndAssertCurrent` accepts a trusted read-only resource
query and its owning synchronous decoder and admission check. It exhausts locked rows
before sampling the native clock in that statement. The domain decoder runs
first, preserving domain-absence denial before the post-lock native check;
then native and policy checks must pass before the mapped row returns. An
asynchronous decoder is rejected. The caller receives no unchecked clock, and
Intake still reads grants/packages in a new statement and checks its final
native/domain predicate after projecting the package. The new native checks
passed 61/61 on disposable PostgreSQL 17.11; General Support passed 53/53.
The [batch receipt](../../../../../docs/output/.tmp/staff-repair-2026-11-24/read-batching/check/private-final-results.json)
records actual results, preserved failures and fixture cleanup.
The November 24 private canonical-selector checks passed 61/61, and the unchanged
General Support signed-in profile passed 53/53. The
[prepared-batch receipt](../../../../../docs/output/.tmp/staff-repair-2026-11-24/query-reuse/check/private-final-results.json)
retains source, logs and cleanup. The dated counts below describe the earlier
Account-only implementation; no browser speedup is inferred.

The checked read-batching path uses one initial statement after the
user lock for TOTP and three for passkeys. Its existing native test also keeps
an independent policy lock held while an invalid native session is denied,
proving that the dependent policy lock does not win that denial. The same case
also extends native expiry and changes native factor generation during actual
waits, then checks the locked row's new proof. Those checks passed. The November
20 measured initial counts fell from four to two
for TOTP and five to four for passkeys. These counts exclude identity resolution and subsequent resource checks.
The existing `pnpm test authentication-client resource-policy` run passed 53/53
checks (52 cases plus their parent) on restricted disposable PostgreSQL 18.6.
Checks cover actual optimized Dashboard admission, statement counts, role/factor/
recovery restrictions, native/policy/key/domain waits, both Lock-now orderings
and unchanged custom selectors. Scoped types/lint and independent code review
passed. Mac SysV setup failures and the corrected warning-state fixture assertion
remain recorded; no system IPC cleanup was attempted. The isolated container,
relay and fixture closed. Public p95 is pending Journey's matched ngrok cohort;
these database checks do not establish the two-second target.
[Scoped patch, inputs, checks and cleanup](../../../../../docs/output/.tmp/auth-account-initial-guard-2026-11-20/review.json).

#### Account heartbeat query batching — November 21

Only `recordAccountSessionActivity`'s exact Account selector/user SHARE path uses
the shorter writer. `lockAccountSessionAccessFacts` retains native SHARE, policy
NO KEY UPDATE and exact-key SHARE in the same order; passkeys still get a fresh
clock after the key lock. Generic/Staff/custom writers keep their existing path.
The CAS UPDATE keeps every sign-in/user/revision, locked/idle/absolute predicate,
its own database clock and zero-row 409. Its RETURNING now supplies actual policy
fields for this Account path.

Raw proof facts stay private and retain PostgreSQL microseconds. Completion uses
the existing `readLockedSessionClockAndCheck` for a fresh exact token, retained
sign-in and native expiry check, plus a read-only comparison of all current facts
and exact passkey ownership against the original raw proof merged with RETURNING.
If they match, the unchanged evaluator uses that fresh clock. If they differ,
the full current inspection runs again. This detects same-transaction trigger
changes to proof, acknowledgement, generations, keys or policy despite held locks.
Any denial rolls back the heartbeat and trigger writes together. Exported proof
and status shapes stay unchanged; there is no activity suppression or new API.

The existing `pnpm test authentication-client resource-policy` run passed 61/61
results (60 cases plus parent) on restricted disposable PostgreSQL 18.6. Healthy
TOTP/passkey activity requires four/six statements after the user lock, down from
seven/nine, with one completion query and no second key lock. Explicit 321 µs
proof values use the fast path. Five trigger-mutation cases prove fallback,
correct denial and full rollback. The original CAS, competing heartbeat, role,
native/policy/key/domain expiry and both manual-lock ordering cases remain.
Scoped types/lint and independent source review passed. The owned fixture,
relay/container/volumes closed; public p95 awaits Journey's matched cohort.
[Scoped patch, native proof and cleanup](../../../../../docs/output/.tmp/auth-account-activity-2026-11-21/review.json).

The four ordinary App Router entries are `app/api/account/profile/route.ts` and
`app/api/account/session/{status,activity,lock}/route.ts`. Each validates configured
transport before importing private services. `account-handler.ts` reuses the shared
bounded session transport in `session-policy-handler.ts`; staff and account paths
keep separate service choices. Profile responses expose name/email, setup facts,
safe viewer IDs and session timing only, with private/no-store headers. There is
no generic profile, email, role or credential-list mutation endpoint here.

The browser's `reauthenticationKey` only requests a fresh sign-in screen. It
invalidates old UI responses and clears transient QR/codes; it does not revoke a
cookie or unlock a policy row. A new native session must be confirmed before the
intent clears, followed by the host's current policy/resource checks.

## Verification

These maintained checks cover different layers; none alone certifies deployed
Auth, native devices, live mail, complete recovery or tax readiness. Historical
counts/results are preserved in the dated handoff and the
[guide baseline](../../../../../docs/output/source-organization-2026-11-08/current-guides.before.tar.gz).
Use current filenames below; old receipt hashes/paths are intentionally unchanged.

### Main runner

From the repository root:

```sh
pnpm --filter @jambo-finance/web test:auth
pnpm --filter @jambo-finance/web test:auth --menu
pnpm --filter @jambo-finance/web test:auth logout
pnpm --filter @jambo-finance/web test:auth onboarding
pnpm --filter @jambo-finance/web test:auth policy
pnpm --filter @jambo-finance/web test:auth password-reset
pnpm --filter @jambo-finance/web test:auth email-otp
pnpm --filter @jambo-finance/web test:auth account
```

Selections are `verification`, `cancellation`, `replacement`, `challenges`,
`versions`, `session`, `recovery-codes`, `logout`, `passkeys`, `password-reset`,
`email-otp`, `account`, `onboarding`, `policy`, or default `all`.
The historical `onboarding` selection name remains a script compatibility string;
its source now uses authentication/account-setup terminology.
The menu lists the same selections in an interactive terminal. Press Enter at
the prompt to cancel. Opening or cancelling it does not start PostgreSQL.

The runner requires existing PostgreSQL server tools even for its combined
selection setup. It checks `pg_config`, then conventional installations;
`AUTH_TEST_POSTGRES_BIN` may select an existing tools directory. It installs nothing.
Each native suite uses a new private Unix-socket cluster with no TCP listener and
an allowlisted environment, not app database URLs/private settings/cloud credentials.
Identity is verified before schema/data work. Current saved migrations run only in
the owned fixture. Shutdown is confirmed before its data is removed; failure retains
the fixture for investigation. Child timeouts still trigger cleanup attempts.

Generated bundles disappear with fixtures. Latest source-hashed results and cleanup
receipts go to `docs/output/.tmp/authentication/`; preserve useful accepted
results before overwriting/clearing them. Reports are evidence for their exact source,
not a certificate for later renamed/changed files.

### Private database request timing

Run `pnpm test authentication-client database-trace` from the repository root,
or select it through the existing menu. The named profile registers only the
trace checks; it does not arm the running app. Offline timing/privacy checks
run without a database. The preserved native case is opt-in through the existing
`JAMBO_FINANCE_AUTH_TRACE_FIXTURE_DATABASE`, `_PORT` and `_PASSWORD` test settings.
Its operator must supply a new empty loopback PostgreSQL 18 database, exact
fixture role and random database name; the case verifies these before writes.
It closes pools, while the operator owns dropping the database/role and stopping
its relays/server. Never point this empty-baseline case at retained development data.

`database-trace.ts` accepts trusted server operations `intake`, `dashboard`,
`staff_workspace`, `staff_intake`, `staff_activity` and `staff_conversation` alongside the existing
heartbeat/passkey labels. Staff transport wrappers run only after existing origin
admission; Intake tracing covers only the validated selected-read branch.
Conversation tracing covers only the validated `read` dispatch after existing
ingress, body and resource checks. Session status/lock, Intake lists, spouse
permissions and other conversation operations are not added to this capture scope.
Services, guards and public APIs stay unchanged.
Production bypasses tracing
before file/database access. Development still requires the existing private,
unexpired local capture file. No new header, environment setting or activation
mechanism is added. New output files request mode `0600`; existing permissions are not
changed. Records retain bounded timings, pool counts, phase labels and random
correlation IDs, never SQL text/parameters, request bodies, headers or user/file IDs.

Explicit FOR…OF relations take precedence over nested FROM clauses. Multiple
targets use `combined_row_locks`; unknown aliases or ambiguous unqualified queries
remain generic rather than being guessed as user locks. Named prepared SQL stays
untouched. Concurrent traces keep their own checkout/query context, and hooks are
restored on success or failure. The returned Response and its unread body remain
unchanged.

An admitted server route may pass optional third argument
`{ enteredAt: performance.now() }`, captured at its own entry before imports.
Never derive it from request headers/body. When armed, the trace adds only
`routeTiming: { enteredAt: <derived UTC ISO>, preludeMs: <number> }`. Prelude ends
immediately before the existing database capture, including arm/pool setup.
It excludes Next work before route entry and does not replace database duration.
Only finite nonnegative monotonic entries within the past 30 minutes are accepted;
missing, future, malformed or throwing contexts omit this optional data. Disabled
tracing never reads the context. Application work still executes exactly once.

November 21 — All four original cases now live in the canonical Auth suite;
the superseded standalone trace file was removed only after equivalent native
coverage and reference checks. Offline checks passed three cases and skipped the
native case; all four checks passed on owned PostgreSQL 18.6, including queued
checkout and a tagged lock
confirmed by pg_blocking_pids. New assertions cover Intake gates/privacy, explicit
and combined lock labels, original parameters/prepared SQL, and error cleanup.
Scoped types/lint passed. The owned database/role, relays, fixture and container
closed. No app trace was armed or live Intake timing measured in this Auth window.
[Source, commands, equivalence and cleanup](../../../../../docs/output/.tmp/auth-intake-trace-2026-11-21/review.json).

The subsequent route-entry extension passed five offline cases with the unchanged
native case explicitly skipped; scoped types/lint passed. No pool/locking code
changed, so native PostgreSQL proof above was not rerun or relabelled. No fixture,
server, browser, database or capture arm was used in this extension.
[Route timing inputs, checks and release](../../../../../docs/output/.tmp/auth-route-entry-trace-2026-11-21/review.json).

November 24, 2026 — Case's frozen private Staff-read assembly passed 61 Auth
policy checks and five offline tracing checks; the unchanged native trace case
was explicitly skipped. Its 49 HTTP checks passed, with strict Web types passing
after installed Next CLI type generation and scoped lint passing. The initial
type-generation failure and two mounted-fixture failures remain retained;
fixture-only tracer forwarding preceded the final HTTP pass. Independent readback
verified the settlement-linked logs and all four pre-update Auth input hashes
against the executed manifest and canonical Auth files. The settlement records
four runner groups and two disposable PostgreSQL clusters removed, with no
resources remaining. These results cover the private assembly, not a fresh
canonical or browser p95 run; Case/Account materialization has a separate receipt.
[Executed inputs](../../../../../docs/output/.tmp/staff-repair-2026-11-24/case-read/combined-input-manifest-r3.json)
and [results and cleanup](../../../../../docs/output/.tmp/staff-repair-2026-11-24/case-read/final-settlement.json)
retain the qualified evidence.

### Password reset email and Staff bridge

Run these sections from the repository root after installing workspace dependencies.
Both are also available through `pnpm test --menu`.

```sh
pnpm test password-reset email
pnpm test password-reset staff-bridge
```

The email section checks the selected template, locale and recipient. The Staff
bridge uses Better Auth's memory adapter and a simulated transaction to check
link capture, delivery after commit, replay and rate limiting. The native Staff
reset suite covers PostgreSQL rollback.

### What the layers establish

| Layer | Source/check boundary | Limits |
|---|---|---|
| Native library + PostgreSQL | Actual Better Auth handlers, Drizzle adapter and application transaction/hooks; exact recovery batches, version races, challenge cancellation, session lineage and confirmed logout | Fixture lifecycle/transport substitutions; most deterministic endpoint suites disable rate limiting. Read each selection's actual role/pool configuration. |
| Account setup | `the Account setup progression and Authentication flow state sections and the account-setup server fixture | UI progression is not server authorization; status fixtures are not device ceremonies. |
| Request/route admission | Configured localhost/ngrok/HTTPS ingress, explicit method/path, canonical URL preservation and rejection before private runtime imports | Offline requests/module substitutions are not live Next/Nginx/Cloudflare acceptance. |
| Session policy | Current factor/generation, group deadlines/locks, recovery restrictions and post-wait rechecks on a real owned DB fixture | Not full client/staff dashboard integration, physical-device or all future resource consumers. |
| ZeptoMail sender | Fake HTTPS responses check From, the Lark reply default, Auth Reply-To omission, tracking, acceptance and errors. Run `pnpm test authentication-client web-email-sender` from the repository root. | Synthetic requests only. Inbox and Lark receipt require live acceptance. |
| Password reset | Native reset links/single-use/password hashing, all-session and old-challenge revocation, retained factors, stale sign-in snapshots, both lock orders and SQL rollback; offline email/UI/route/limiter checks join onboarding | Captured email is not live delivery. Browser response fixtures do not change credentials; the native PostgreSQL selection does. |
| Signup email OTP | Native issue/hash/consume, committed wrong-attempt accounting, duplicate/signup/resend/verification contention, user-before-expired-cleanup locking, partial signup receipts and enabled database quotas under a restricted runtime login | Captured codes are not inbox delivery. Named races and separate quota cases do not establish load or physical-device/autofill acceptance. |
| Own account and credential addition | Safe own-account projection, server-selected founder/Admin30, Staff5 or client15 idle timing, revocation/lock checks and five-minute full-sign-in requirement around native passkey enrollment | Disposable restricted runtime only; controlled current eligibility selects timing, never admission. Software credentials and in-process HTTP do not establish physical-device or final client-page acceptance. |

Settings enrollment adds an exact displayed user/session assertion at native
options and verification. The `Passkey enrollment native transport` section of
`tests/browser/account.test.mjs` runs the installed client/plugin
and SimpleWebAuthn conversion with substituted HTTP/OS boundaries,
proving both requests carry operation-scoped headers. Native `account` cases test
cross-account and same-user replacement-session rejection, unchanged stored state
and no staged cookies. Existing headerless native/onboarding clients stay covered
by the separate passkey regression selection. These checks do not prove a physical
device ceremony or final deployed/browser acceptance.

Actual lock races use independent PostgreSQL backends and observed blockers rather
than choosing winners with a sleep. SQL-error cases verify rollback/withheld receipts;
a lost response is not automatically a failed commit. Native cookie jar tests are
not physical-browser transport tests. Caller-transaction session rechecks and case
permission tests complement these suites; they do not replace each other.

### Offline route and client checks

These checks run with the workspace dependencies and pinned Node installed.

```sh
pnpm test authentication-client passkey-capability
pnpm test authentication-client ingress
pnpm test authentication-client routes
pnpm test authentication-client redirects
pnpm test staff session-policy-routes
pnpm test staff session-controller
pnpm test staff session-request
pnpm test staff session-http
```

From the repository root, run a section by name.

```sh
pnpm test authentication-client resource-admission
pnpm test authentication-client legacy-setup-redirect
pnpm test staff logout
```

Omit the section to run the suite's default checks. `test:auth onboarding`
also runs these checks. The named passkey capability section in the Auth
client suite checks secure context, absent browser APIs, unavailable built-in
verification, probe failures, and the native method receiver with simulated
browser inputs.
Choose **Authentication → Passkey capability** from `pnpm test --menu`
to run the same section interactively.

The session-control wiring executes real route entries/dispatcher/facade with
explicit eligibility/database replacements. Exact body/method/Origin/Fetch Metadata
checks prove transport selection; they do not grant an identity or case permission.

Named offline contracts retain recording-adapter and SQL coverage.

```sh
pnpm test authentication-client session-reference
pnpm test authentication-client group-logout
pnpm test authentication-client passkey-options
pnpm test authentication-client passkey-credentials
```

These compile actual modules using existing tooling, block external network and do
not prove real PostgreSQL contention/rollback. Keep useful assertions distinct from
real database suites. Do not mistake a test loader's substitutions for production
connection selection. Test infrastructure has no product import path.

### Built-server configuration profiles

After a coordinated production build:

```sh
pnpm test authentication-client production
```

The runner checks configured enabled and unconfigured/denied pages/API methods,
locale-aware registration links and exact social artwork. It uses an owned brief
loopback host and fixed test inputs without successful native signup or live mail.
Inspect its actual selected modes/options before execution. Runtime production mode
alone no longer closes Auth. This is not Docker/VPS/ingress acceptance or evidence
that a real DB/mail configuration is ready. The separate error-page runner tests
native recovery and metadata limits.

### Browser, local and Neon boundaries

Run `pnpm test authentication-client browser-sign-in-help` to check the
registration prompt and sign-in help with synthetic HTTP in disposable Chromium.
On November 16, both locales passed at desktop and phone widths. Each of the
four keyboard transitions made zero requests beyond the one registration
status read. Warm sign-in form readiness was 69–75 ms with zero failures.
One attempt per profile is a smoke check. The representative p95 remains open.

The current [connected browser guide](../../../tests/browser/README.md#connected-native-auth-and-cases) distinguishes
owned disposable clusters from the explicit existing-development-Neon mode. Both
capture mail for planned synthetic actors; the real app sender is not replaced.
Never run empty-baseline synthetic tooling against retained manual demo accounts.
The normal application uses its configured origin, database, and mail settings. A name
ending in founder/staff creates no authority.

Older owner-local smoke and 0003/0007 cutover receipts remain historical. Their
excluded helpers and pinned schema/empty-target prerequisites must be reviewed before
reuse; do not weaken them to accommodate newer schema/data. The exact cleanup scope,
factor/case references and unchanged-source checks matter more than old case totals.
[Database guides](../../../tests/database/README.md) own migration/grant/operator checks.

### Maintenance

Preserve immutable migrations and named credential uniqueness constraints after
library schema generation. Keep timezone-aware Auth timestamps and independent
session/factor bindings. Version upgrades require reviewing the maintained library
and these integration seams; a source-only rename is not a new library version.

Do not delete old failure/race tests because a later happy path passes. Consolidate
repeated fixture loading only when each denial, race ordering and cleanup assertion
survives. CI currently runs lint/types/container smoke, not all suites here; report
which exact selections actually ran and their source/build limits.

When dependencies are already installed, the same runner can be invoked directly
from the repository root with the project-managed Node binary:

```sh
node_modules/.bin/node apps/web/tests/authentication/run.mjs password-reset
```

This avoids package-manager synchronization during a test-only check. It does not
install missing dependencies. Keep the package/lockfile owner involved if an
existing install needs repair; do not fetch packages as a hidden test prerequisite.

## Dated verification

### November 10 OTP delivery and account setup

The OTP delivery gap is fixed locally. Founder1 was not reset or recreated, and this pass did not connect to the development Neon database or send a live email. Normal signup/sign-in no longer stops at the standalone setup summary. Source is uncommitted; publication remains separate.

The important server change is in `src/server/authentication/email-verification-otp.ts`. Previously the code did this after storing a code:

```ts
await context.runInBackgroundOrAwait(delivery());
```

That name sounds like it always waits, but the production background handler registers work with Next's `after`. Registering the work finishes before SES accepts or rejects the email. Awaiting the registration therefore allowed a successful HTTP response while expired AWS credentials caused the actual send to fail later.

The loop now does this:

```ts
for (const delivery of deliveries) await delivery();
```

This loop is still AFTER `runTransaction` returns. Better Auth generates/stores the code inside the existing serialized transaction, commits, and releases account/advisory locks. Only then does the request wait for the sender. A waiting mail provider therefore cannot hold those locks. The native regression explicitly obtains both locks from another PostgreSQL connection while a send is paused, then releases the send and confirms the response completes.

A rejected provider/transport promise becomes a sanitized HTTP503 with `EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE`. Original credential/provider details are not returned. This means provider acceptance is unavailable or unconfirmed, not that an email can be proven never to have arrived. A network timeout may lose the acceptance response after the provider accepted a message; that is why the wording preserves uncertainty and there is no automatic resend.

Signup is slightly different from resend: the account may already be committed when sending fails. The signup hook returns `emailVerification: 'delivery-unavailable'` rather than asking the browser to register the account again. Storage failures retain `unconfirmed`, and neutral duplicate signup retains `requested`. The existing duplicate-signup behavior and explicit resend for an existing verified account remain intact.

The client path is `authentication-client.ts` → `flow-store.ts` → `screens.tsx`.
The memory-only store records `delivery-unavailable`, and the verification
screen shows an inline alert. The local action and persisted state share one
message. The alert tells users to check inbox and spam and enter an arriving
code. Provider acceptance never guarantees inbox delivery.

**November 13 resend follow-up.** Signup and every resend now start the UI
cooldown, including uncertain responses. The store blocks repeat submissions
and honors `Retry-After`. PostgreSQL independently enforces 30 seconds per
normalized email under the existing advisory lock, in addition to Better Auth’s
native per-IP limit. The reservation and code rotation commit together before
delivery. A blocked request leaves the current code usable. Neutral resend and
duplicate signup also reserve the cooldown without sending mail. A neutral
reservation cannot suppress the first real signup. The existing `rate_limit`
table stores an HMAC key in a separate namespace. The existing Neon runtime role
has the necessary permissions. No schema change was needed. An uncertain mail
send logs the opaque Agent reference, elapsed time, failure stage, HTTP status
when present, and bounded receipt checks. It excludes recipient, code, token,
provider request ID and raw response.

Run `pnpm test authentication-client` and `pnpm --filter @jambo-finance/web
test:auth email-otp`. This pass verified 321 offline and 35 native checks,
including an accepted send with a lost response, a cross-IP resend, neutral
signup and code verification after a blocked resend. Next.js type generation,
TypeScript, scoped lint and the selected English Vale check passed. Native
Swahili and live inbox acceptance remain open. Registration and both localized
verification pages returned 200 on the configured ngrok host after it came back
online. No live mail was sent. The isolated source copy and private PostgreSQL
fixture were removed.

**Live ngrok retest, November 13.** The existing verified development
account received one OTP from the configured sender at 12:38 Pacific, as
confirmed by the owner. The first request saved one code and returned 503
`EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE` because the app could not confirm the
mail handoff. Two immediate concurrent resends returned 429
`EMAIL_VERIFICATION_RESEND_LIMITED` with 28 and 29 seconds in `Retry-After`.
Read-only Neon checks confirmed the blocked requests preserved the same live
code, account identity, verification status and credential counts. No code
was submitted and no account was reset. The separate commit candidate passed
36 native OTP checks, 315 offline Auth checks, TypeScript and scoped lint.

At 13:56 Pacific, one instrumented resend reproduced the 503 in 2.87 seconds.
ZeptoMail responded in 378 ms with HTTP 201, one `EM_104` entry and a valid
request ID. The strict HTTP 200 check caused the false failure. Both rapid
retries returned 429 with 28 and 29 seconds in `Retry-After`. The parser now
accepts 200 and 201 with the same validated receipt. The existing Web email
sender tests replay both accepted statuses and reject 202 and invalid 201
receipts. The native suite passed all 36 checks on disposable PostgreSQL and
removed the fixture. At 15:55 Pacific, the corrected ngrok runtime returned
200 in 1.974 seconds for one resend, then two 429s with `Retry-After: 29`. No
cookies were issued and no acceptance warning was emitted. This confirms
provider acceptance through the app. Inbox delivery for this send is unverified.

**Resuming verification, November 13.** A fresh `/verify-email` page shows the
signup email field before the existing code field. The form sends both values
to the native verification operation. If the current flow already has a signup
address, that address takes precedence. The fresh-tab address stays in the form
until verification succeeds, then prefills sign-in in memory. Refreshing or
re-entering an address does not send mail. A separate resend action uses the same
30-second server limit and `Retry-After` countdown. Verification requires the
existing code, keeps the user signed out, and preserves validated continuation.

From `apps/web`, `node tests/authentication/run.mjs --web authentication-client
email-transport` exercises both languages through the installed client, and
`node tests/authentication/run.mjs email-otp` verifies native OTP and cooldown
behavior in disposable PostgreSQL. The composed run passed 325 offline Auth and
36 native OTP checks, web TypeScript and scoped lint. Isolated Chromium passed
reload and fresh-tab recovery in English at 1280px and Tanzanian Swahili at 360px.
The browser used synthetic OTP responses and checked invalid/expired codes, 429
feedback, the original code, clean URLs/storage and ordinary localized sign-in.
Selected English copy passed Vale. Independent native Swahili review and live
mail were outside this run. The browser and database fixtures were removed.

The redundant page was `/setup-complete`, not `/api/onboarding/status`. The status API still supplies current server facts used by onboarding and protected-resource admission. Required email, authenticator, exact recovery-batch acknowledgement and normal account/session checks are unchanged.

In `flow-provider.tsx`, `native.finish()` now returns its asynchronous result. Passkey Continue and Skip call it through the existing action handler; it rereads current status and invokes the existing guarded completion callback. The routed host also finishes a terminal setup state without another click. It only does that at the terminal screen, so a true server setup flag after recovery acknowledgement does not skip the optional passkey choice. Guards still reject incomplete, unavailable, busy, unconfirmed-logout and reauthentication states; duplicate and late completion are tested.

`route-content.tsx` no longer navigates through the terminal summary URL. Routed `AuthenticationContent` opts into a loading transition instead of the checklist. The page file at the old URL remains as a conventional Next.js redirect: it validates the locale and the same single safe continuation, then redirects to that destination or localized `/account`. Arbitrary URLs, repeated `next` values and unrelated token/email parameters are not forwarded. The destination still performs its normal authorization. Native progress now has five visible steps. Approved preview artwork/catalogs remain because the preview still consumes them.

Embedded hosts are deliberately distinct. Source review caught that Staff invitations need an explicit acceptance click. They therefore keep the existing host-labelled Continue/Accept action, without the native checklist; only the normal routed host opts into automatic completion. Presence of an existing cookie does not silently accept an invitation.

Verification: the maintained onboarding selection passes519/519; the real Better Auth disposable PostgreSQL OTP suite passes33/33, including provider pending/rejection, lock release, duplicate signup, factor preservation and replay/rate rules. The installed server binaries used here were PostgreSQL17.11, not an assumed PostgreSQL18 installation. Full no-emit/nonincremental web types, uncached scoped lint,12MJS syntax checks and diff checks pass. Two stale test loaders were adapted to the existing Staff reset/shared Dialog imports without changing their test assertions or production features. The two new focused test files are registered in the normal onboarding runner.

The synthetic browser review exercised real form/store components with fictional HTTP responses: signup failure, resend failure, explicit recovery, EN light and SW dark phone feedback, embedded confirmation, automatic completion and the actual Next redirect. It sent no real email and used no real account. The owned scaffold emitted theme-attribute hydration diagnostics because its simplified root differs from the production layout; a clean console or production startup result is not claimed. Screenshots and raw results are adjacent to this walkthrough.

Cleanup is complete: the private PostgreSQL fixture stopped and was removed; all31 pre-existing IPC IDs match; the synthetic UI app/dependency link, host and tab were removed; viewport reset; previous test reports restored after preserving this run's useful results. Main Next PID96994 and ngrok were retained. The existing14:00 Account reminder was not changed or duplicated.

### November 11 authenticator replacement browser candidate

Checked on 2026-11-11 with the installed Chromium browser and Next.js 16.4.5 dev
using webpack. The localhost-only server used an isolated archive of HEAD
(040dfac) with the reviewed Auth files overlaid and a disposable Chrome profile.
The actual Next page, locale layouts, metadata, navigation and React components
ran. Chrome DevTools Protocol intercepted the browser's API requests and
provided synthetic responses. Unknown API paths and external page requests
failed closed. No real account, database, mail provider, deployment or
production host was used.

| Check | Result |
| --- | --- |
| Direct English and Swahili pages | Both real Next routes returned 200 and their own localized title and description. Both set noindex/nofollow and no-referrer. The dev responses emitted Cache-Control no-store. |
| QR and manual setup | Desktop presented the labeled QR, switched to the manual key, copied it through the Chromium Clipboard API, and returned to QR. The fixture key never appeared in the address, local storage or session storage. |
| Incorrect code and cancellation | One rejected confirmation showed its specific error. One explicit cancellation cleared setup and showed that the current authenticator still works. |
| Lost confirmation | A simulated connection failure produced the uncertain-result instructions. There was no confirmation button or automatic replay. |
| Hidden tab on narrow Swahili layout | The 360px view had no horizontal overflow. Switching to a second real Chromium tab set the Auth document to hidden. Returning removed the QR and manual key controls and kept code entry available. |
| Confirmed result | Confirming from the concealed state showed the localized completion copy and linked to /sw/sign-in. |
| Mobile language switch | Swahili to English stayed in the replacement route family, displayed English and updated the page title. |
| Recent sign-in required | A stale-proof response showed the fresh sign-in action. The embedded password/TOTP path used the tailored descriptions, offered no recovery-code control, retained its pending TOTP challenge through simulated visibility events, and required the password again before restarting with the fresh session binding. |

All assertions passed. No browser runtime exceptions or unexpected fixture API
requests were recorded. Next dev printed a React script-tag warning during the
working client language transition. These checks exercised UI behavior with
synthetic HTTP outcomes. They did not exercise a physical phone, native
authenticator or real credential change.

### Candidate source hashes

```text
676df7d3d6d6812fce6ff1b4cca2d3b60cde0b28d9770b996331adf4ff585861  src/features/authentication/authenticator-replacement.tsx
d77bed45a30963ea0eed48628a6c8438a436e70931ddf065ca0bc9562fe60d60  message-catalogs/authentication/replace-authenticator/en.json
438abe255b0488696ecfa318104100d7d7a53ee551e3ead78d606d4c0cc6cb77  message-catalogs/authentication/replace-authenticator/sw.json
```

### Commit follow-up

A second isolated Chromium run used the updated replacement component, flow
provider and session-change channel. The copied flow store included the three
initial-status changes only. The other pending challenge-preservation edits
were excluded. The same loopback-only Next dev, disposable Chrome profile and
synthetic HTTP boundaries applied.

| Check | Result |
| --- | --- |
| Recent sign-in status round trips | Exactly one GET /api/onboarding/status after opening the direct page, still one after opening inline sign-in, still one after password and the TOTP challenge (including simulated visibility), and exactly two after successful TOTP. There was no self-echo read. The second start required re-entering the password and sent the newly verified session binding. |
| Uncertain confirmation with the previous session still valid | The page kept the new-then-previous authenticator guidance. Clicking Sign in opened the normal native sign-in form in the replacement page, with the ordinary recovery-code option on the challenge. It did not redirect using the old session or repeat confirmation. Exactly one status GET and one confirm POST were observed up to the challenge. |
| Session notification while confirmation was in flight | A separate browser BroadcastChannel instance sent the app's session-change hint while the confirmation response was held. The manual key disappeared before the reply. Releasing the success response still showed completion, and the total status GET count stayed at one. |

All three scenarios passed with no browser runtime exceptions or unexpected
fixture API calls. No real credential, account, authenticator, database, mail
or deployed target was involved.

#### Follow-up source hashes

```text
53d4ccbeb5d4978392559f4bdf68efb5c8455ddcf7d146e0c9e35611c910e0ee  src/features/authentication/authenticator-replacement.tsx
53fdacba609983ecb5ed681696fd2b648ea974ce38f176c6d4b140efc3f90bd9  src/features/authentication/flow-provider.tsx
533f83927f6cd0fbac5d837172e3354b9f0ca0c81e864dea596f6ed99fbbce15  src/features/authentication/flow-store.ts
1160c37c50e5cb8088a2bc26249ac749df89050c5ee6f1831511031819c5cdd1  src/features/authentication/session-change.ts
```

### November 11 authenticator replacement committed retest

Commit: c520618b0e2caf6aa3c644087011234565c91e55.
Runtime: Next.js 16.4.5 development mode with webpack, isolated loopback server
and disposable Chromium profile. The test used an exact committed source
archive with no source overlays or environment files. Browser interception
provided synthetic API responses and blocked unexpected API or external browser
requests. The actual Next routes, locale layouts, React flow, browser
clipboard, and tab visibility ran.

The runner exited 0. Sanitized output follows.

```text
PASS real Next direct en: 200, localized title/description, noindex/nofollow, no-referrer, no-store
PASS real Next direct sw: 200, localized title/description, noindex/nofollow, no-referrer, no-store
PASS desktop QR/manual and real clipboard copy, no key in URL/storage, wrong code remains actionable, cancel removes setup; 1 status GET
PASS 360px Swahili, no horizontal overflow, real tab background conceals both secrets, confirmed code-only success links to /sw/sign-in; 1 status GET
PASS 360px locale switch retains replacement route family and updates title
PASS stale proof inline password/TOTP with no recovery action; cumulative status GETs direct/inline/challenge/verified = 1/1/1/2, fresh-bound restart adds none
PASS uncertain confirmation gives new/previous guidance and normal inline sign-in while old session remains; no replay/redirect; 1 status GET
PASS independent broadcast hint conceals key while confirmation is pending, preserves confirmed outcome; 1 status GET
PASS all scenarios; no browser runtime exceptions or unexpected API calls
```

The working locale transition again produced the Next dev React script-tag
warning. There were no uncaught browser runtime exceptions. This run did not
use a real account, physical authenticator, shared dev server, PostgreSQL,
Neon, email provider or deployed environment. The localhost server and
disposable Chromium profile were closed after the test.

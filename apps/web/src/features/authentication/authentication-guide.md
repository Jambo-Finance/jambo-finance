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

### Spouse invitation

The local spouse invitation page uses the existing sign-in and verification
forms. The link never supplies an email address or a case role. A signed-in
viewer can explicitly accept through the Case service. The service confirms
the intended verified account and current session, then admits that spouse’s
section of the selected case. Reopening the invitation can recover an accepted
link. The return after sign-in preserves the exact case and `participant=spouse`
without the invitation token. The Case service owns the access grant, its
revocation and the spouse-only read and save. Form 8879 uses its separate
signer checks.

Run `pnpm test authentication-client continuation` for the invitation transport,
refused and mismatched responses, and the exact return selection. The named
`route-provider` and `session-redirects` checks cover the existing sign-in and
session return. They passed 115 checks with the ingress cases. The Account
Intake suite passed 82 checks. The existing `account browser-joint-validation`
section also has an opt-in run with `JAMBO_ACCOUNT_SPOUSE_INVITATION=1`, a
disposable PostgreSQL database and a local browser. On December 8, it verified
an ordinary same-device save, explicit acceptance and a spouse-only save by the
invited account, return to the same section after a fresh password and
authenticator sign-in, and refusal after withdrawal while the spouse remained
signed in. The Case database check also passed for wrong-account, expiry,
revocation and primary-only access. The regular app pilot stays off.
Physical-device acceptance and warm p95 are still open.
[Verification](../../../../../docs/output/.tmp/auth-spouse-screen-2026-12-08-puyssn41/verification.json).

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

Resend reserves a 30-second cooldown per normalized email and rotates old
codes in the same transaction. A denied resend leaves the current code usable.
Native wrong-code, expiry, and exhausted-attempt responses commit defensive
counter and cleanup writes. Unexpected failures restore the old batch. The
request awaits the sender after commit and lock release.

Signup receipts are `requested`, `delivery-unavailable`, or `unconfirmed`.
The account can already exist when delivery fails. A resend can return
`EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE` when provider acceptance is uncertain.
The user can enter an arriving code or resend after the cooldown. Native IP
limits still apply. Codes are hashed, expire after five minutes, and allow
three wrong guesses. Verification leaves the user signed out.

### Finding the saved authenticator entry

The challenge uses the email already in the flow to identify the entry in the
authenticator app. Without that hint it gives generic guidance. It covers
renamed entries and the most recently confirmed replacement using the
existing input description and one-time-code autocomplete. It makes no request.

Use the `route-provider` and `browser-recovery-code` selections under
`pnpm test authentication-client`. On November 20 all 42 provider cases and
four EN/SW desktop/phone browser profiles passed; native wording and physical
authenticator acceptance remained open. [Source and checks](../../../../../docs/output/.tmp/authenticator-entry-hint.sleqfn52/review.json).

### Retrying or restarting sign-in verification

`flow-store.ts` uses a scoped deadline when native verification supplies a
valid Retry-After. Both code methods block submissions during the wait.
Native expiry or exhaustion ends the challenge even with HTTP 429. New
sign-in, departure, logout or invalidation clears the deadline. No timer
submits a code. Revisions prevent earlier responses from restoring it.

Invalid-code errors focus the field. An ended attempt removes code entry and
focuses Restart. Restart asks for the password again and preserves the safe
continuation and any embedded host. Unknown outcomes remain uncertain.

Use `flow-store`, `route-provider`, `reauthentication-dialog` and
`browser-recovery-code` under `pnpm test authentication-client`.
The November 20 run passed four EN/SW profiles with 80 successful synthetic
feedback samples at 57.2–69.6 ms p95. Native Swahili, assistive technology,
public/Neon and hardware acceptance remain open. [Checks and cleanup](../../../../../docs/output/.tmp/challenge-retry-2026-11-20/review.json).

### Recovering from an interrupted Auth request

`authentication-client.ts` gives each HTTP request, including response-body
consumption, a 15-second deadline. Each passkey request has its own deadline
with the device chooser outside that timer. Genuine device cancellation
retains the ordinary message. An unsettled verification remains uncertain
even if the SDK reports cancellation. There is no automatic retry or claim
of rollback. Current store revisions and server admissions still apply.

Run `pnpm test authentication-client network-recovery` with the pinned Node.
The November 20 run passed 132 focused checks and four synthetic EN/SW
desktop/phone profiles. The exact timeout was 15,013–15,036 ms. Whole-Web
types were blocked by concurrent Intake errors and the broad Auth default
had ten existing portable-mail fixture import failures. Read the
[verification record](../../../../../docs/output/.tmp/auth-network-recovery-2026-11-20/review.json)
for exact inputs, remaining acceptance and cleanup.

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

The authorized first step is Support triage under
[Q-011](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#152-open-decisions-required-to-finalize-implementation).
The localized `/get-help-signing-in` page uses fixed Support and sign-in links
without mounting the onboarding flow. Opening a ticket changes no account
credentials or sessions. One-ticket email proof does not establish original
account ownership. Keep credentials and sensitive records out of the ticket.

The recovery design starts with clients. A reviewer needs a dedicated grant,
a current session and recent strong proof. Bind the request to independently
verified ownership of the exact account and prohibit self-approval. Any
future privileged-target lane needs two other authorized reviewers. The
ownership method, handoff channel, reviewer coverage and contested-notice
owner are still open. Leave credential recovery unavailable where those
decisions are unresolved.

Once separately authorized, lock and recheck the current reviewer and exact
approval revision. In one transaction retire old sessions, factors and
challenges, record audit and durable delivery intent, and bind an expiring
one-use setup handoff to the account and revision. Notify prior verified
contacts without sending the setup link to them. Require a new password,
new verified authenticator, exact recovery-batch acknowledgement and full
sign-in before protected access. Retain roles and business records.

Run `pnpm test authentication-client browser-sign-in-help` for localized
metadata, navigation and keyboard access, and `browser-recovery-code` for
the challenge and restricted result. The implemented English and Swahili
desktop/phone profiles and admitted Next routes passed on November 14.
Native Swahili remains pending. The [early inline design](../../../../../docs/output/authentication-inline-recovery-2026-11-14/desktop-expanded.png)
and [phone preview](../../../../../docs/output/authentication-inline-recovery-2026-11-14/phone-expanded.png)
remain design evidence. Before activation, exercise revoked/stale reviewers,
concurrent approval, rollback, expiry/replay, exact-account redemption,
controlled handoff reissue and access denial until fresh sign-in in owned
PostgreSQL. Test delivery retry separately.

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

Factor evidence combines the PostgreSQL clock and exact current factor facts
after native verification. Password plus TOTP went from 76 to 74 statements
and its sampled p95 from 7.301 to 6.792 s. Passkey sign-in went from 36 to 35
statements and 4.482 to 3.451 s. These were restricted warm Neon handlers with
captured mail and software credentials, two warmups and twelve measured
trials per factor and variant. The sample p95 was the maximum. Browser,
physical devices, wake and independently attributed locks were outside scope.

#### Combined queries on Neon — November 13

The follow-up combines the challenge read under the user lock, atomic policy
and retained-reference insertion, and expiry during the status projection.
Native verification, separate final expiry and transaction rollback remain.
Matched warm Neon password plus TOTP went from 74 to 66 statements and
6.799 to 6.256 s at sampled p95. Passkey went from 35 to 33 statements and
3.187 to 3.015 s. The local combined candidate passed 167 native, 19 onboarding,
22 reference and 314 offline checks, plus types and scoped lint.

#### Better Auth Drizzle joins — November 13

The existing pool uses schema-backed Drizzle joins where the native Auth
query models are available. Schema-less fixtures retain separate reads.
Matched warm Neon password plus TOTP went from 66 to 62 statements and
5.824 to 5.772 s at sampled p95. Passkey went from 33 to 32 statements while
the maximum increased from 2.989 to 3.181 s. The candidate passed 257 native
and 314 offline checks, the focused onboarding and reference selections, and
types/lint. Use `test:auth challenges` or `test:auth passkeys` for those checks.

#### Sign-in round-trip budget — November 13

Routed TOTP and passkey sign-in can use a committed `onboardingStatus` receipt.
The client checks native identity, factor and, for a passkey, the session ID.
Missing or invalid receipts trigger the normal read. Embedded and explicit
reauthentication retain their normal reads. Resource admission remains separate.

Challenge ownership takes the user lock, then reads fresh exact challenge and
factor facts. Native consumption uses the matched unexpired row. Fresh session
creation reuses that lock and database time. The native rate limiter keeps its
keys and quotas, with one atomic admission update and bounded expiry cleanup.

| Warm in-process path | Statements before → after | Median before → after | Final maximum |
| --- | ---: | ---: | ---: |
| Password plus TOTP through status | 62 → 33 | 5.314 → 2.827 s | 2.951 s |
| Password | 24 → 18 | 2.102 → 1.579 s | 1.656 s |
| TOTP | 31 → 15 | 2.615 → 1.248 s | 1.353 s |
| Passkey through status | 32 → 15 | 2.704 → 1.256 s | 1.277 s |

Two warmups and twelve timed trials per method used the restricted Neon role
with native rate limits, Node 26.13.0 and Better Auth 1.7.19. Receipts matched
an independent signed-cookie status read. Browser, tunnel, device and
concurrent-load timing were outside scope. The composed timing tree passed
261 native, 322 offline and 22 session-reference checks. The scoped commit
candidate separately passed 259 native, 315 offline, 22 session-reference
and 19 onboarding checks. Both passed type generation, TypeScript and lint.

#### Exact-session admission and warm browser timing — November 15

`recheckCurrentSession` materializes the exact locked native row before
reading the PostgreSQL clock. Current token, policy and expiry checks remain
after later waits. `pnpm test authentication-client resource-policy` covers
waits that expire, replace or revoke the session before policy admission.

The matched local Chromium comparison used the connected disposable
PostgreSQL 17.11 fixture, restricted role, synthetic data, captured mail
and a software passkey. Twenty attempts per profile followed two warmups.
Both arms had zero failures and no follow-up status requests after the valid
20 TOTP and 20 passkey receipts. English desktop p95 went from 337 to 246 ms
for password submit, 202 to 145 ms for TOTP submit, 455 to 188 ms for
passkey, and 490 to 378 ms for the combined actions without user dwell.
Neon/browser transport, mobile, hardware and warm setup/recovery remained open.
The candidate also passed all 43 policy, 19 onboarding, 37 passkey,
38 recovery-code and 323 offline checks, plus types/lint and the two-locale
Chromium recovery-code check.

The fuller older trial tables and their scope remain in the repository
history at `9118b149` in this guide. Current acceptance uses the
[project timing contract](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#interactive-response-time).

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
timing under the user lock: 30 minutes for founders, Workspace Admins and
clients, fifteen for ordinary Staff, with a two-minute warning and eight-hour
maximum. Timing is separate from admission; neither a selector argument nor a
status DTO grants a role.

The shared session controller keeps one recent activity intent through a busy
request or 30-second throttle window. A fresh same-session read can reconcile
one interrupted or conflicted renewal. Concealment, account or policy change,
manual lock or confirmed expiry discards pending intent. Trusted visible pointer,
keyboard, submit, wheel and touch input can renew; automated polling cannot.
Routine renewals do not reload peer tabs; each reads current policy on return or
at its deadline. **Keep working** and **Lock now** stay explicit.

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
native/domain predicate after projecting the package. The
November 24 canonical-selector and read-batching checks each passed 61/61.
General Support signed-in passed 53/53. The [selector receipt](../../../../../docs/output/.tmp/staff-repair-2026-11-24/query-reuse/check/private-final-results.json)
and [batching receipt](../../../../../docs/output/.tmp/staff-repair-2026-11-24/read-batching/check/private-final-results.json)
retain the separate sources, failures and disposable PostgreSQL 17.11 results.
The measurements below cover the earlier Account-only implementation.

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

Use `pnpm test authentication-client database-trace`. Offline checks run
without a database. The opt-in native case accepts only an empty owned
loopback PostgreSQL 18 fixture and verifies its database and role before
writing. It closes pools. The fixture operator removes the database, role
and any relay processes. Do not use retained development data.

Tracing activates only for the bounded supported operations with an existing
private, unexpired development capture. Production bypasses it before file
or database access. Output retains phase timings, pool counts and generated
correlation IDs. It excludes SQL text and parameters, request material and
record identities. Concurrent checkout contexts stay separate and restore
their hooks on every exit. Unknown lock shapes remain generic.
An admitted route can supply its own monotonic entry time. The optional
prelude measures time before database capture, outside Next dispatch.

On November 21 all four original tests passed on disposable PostgreSQL 18.6.
The route-entry extension passed five offline checks with the native case
skipped. [Native scope and cleanup](../../../../../docs/output/.tmp/auth-intake-trace-2026-11-21/review.json) ·
[Route timing extension](../../../../../docs/output/.tmp/auth-route-entry-trace-2026-11-21/review.json).
The November 24 frozen Staff-read assembly separately passed 61 policy,
five offline tracing and 49 HTTP checks. Native tracing was skipped.
The [settlement](../../../../../docs/output/.tmp/staff-repair-2026-11-24/case-read/final-settlement.json)
and [manifest](../../../../../docs/output/.tmp/staff-repair-2026-11-24/case-read/combined-input-manifest-r3.json)
retain the original failed attempts, exact inputs and fixture cleanup.
These checks establish neither an app capture nor current browser p95.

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

| Layer | Coverage and limits |
| --- | --- |
| Native Auth and PostgreSQL | Actual credential, proof, recovery, lock and transaction behavior on owned fixtures. Most deterministic endpoint suites disable rate limiting. Check the selected fixture's grants and rate rules. |
| Account setup and browser | Safe setup/status progression, locale, pending UI and credential transport. Synthetic and virtual-device cases do not establish physical-device acceptance. |
| Route and policy | Exact ingress, clock and factor checks, and post-wait rechecks. Current resource authorization belongs to the destination. |
| Mail and reset | `pnpm test authentication-client web-email-sender` checks the ZeptoMail sender with fake HTTPS responses. Native reset covers token consumption, password change, session/challenge revocation and unchanged factors. Captured mail does not establish delivery. |
| Signup OTP | Native hash/issue/consume, committed attempts, replay, contention and restricted quota behavior. The browser checks form and receipt handling. |
| Account passkeys | The installed client binds exact displayed user/session to both native enrollment requests. Native `account` checks reject admission changes, and `passkeys` covers separate onboarding callers. |

Database race fixtures use independent backends and observed blockers.
SQL-error cases check rollback and withheld receipts. A lost response alone
cannot establish rollback.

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

`pnpm test authentication-client browser-sign-in-help` uses synthetic HTTP
in disposable Chromium. The November 16 smoke passed EN/SW desktop and phone
with 69–75 ms warm form readiness and no extra Auth request during keyboard
navigation. One attempt per profile leaves representative p95 open.

The [connected browser guide](../../../tests/browser/README.md#connected-native-auth-and-cases)
distinguishes disposable clusters from explicitly selected development Neon.
Both capture mail and use synthetic accounts. Keep empty-baseline tooling away
from retained demo accounts. The [database guide](../../../tests/database/README.md)
owns migration and fixture checks. Historical owner-local and old cutover
receipts still carry their original schema and target prerequisites.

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

The November 10 fix waited for mail acceptance after native code creation and
transaction commit. The regression obtained both user and advisory locks on
another PostgreSQL connection while the sender was paused. The routed setup flow
now finishes after the optional passkey choice. The old `/setup-complete` route
redirects to a validated continuation or localized Account. Staff invitations
retain explicit acceptance, and `/api/onboarding/status` still supplies current
setup facts. The onboarding run passed 519 checks and disposable PostgreSQL
17.11 passed 33 native OTP checks. Synthetic browser coverage included automatic
completion, embedded confirmation and two locales. Its simplified layout
emitted theme hydration diagnostics.

The November 13 OTP follow-up added the HMAC-keyed per-email cooldown in the
existing `rate_limit` table, beside Better Auth's IP limit. An ordinary neutral
duplicate reserves the cooldown without sending and cannot suppress a first
real signup. The disposable run passed 321 offline and 35 native checks,
including an accepted send with a lost response and a blocked resend that left
the original code usable.

In the November 13 ngrok retest, the owner confirmed one inbox arrival despite
a 503. Two concurrent resends returned 429 without rotating the code. A later
instrumented 503 exposed the cause: ZeptoMail returned HTTP 201 with a valid
receipt, but the adapter accepted only 200. The corrected path accepted a valid
200 or 201 and continued rejecting 202 and invalid receipts. A new ngrok resend
returned HTTP 200 in 1.974 s, followed by two limited resends. This establishes
acceptance by ZeptoMail for the corrected send. Its inbox arrival is unverified.
The separate commit candidate passed 315 offline and 36 native checks.

Fresh-tab verification uses an explicit email/code form, leaves the user
signed out, and retains a validated continuation. Opening or reloading the
form sends no mail. The composed follow-up passed 325 offline and 36 native
checks and synthetic Chromium recovery in EN desktop and SW phone profiles.
Independent native Swahili and live mail remained separate. Use
`pnpm test authentication-client email-transport` and
`pnpm --filter @jambo-finance/web test:auth email-otp` for the named checks.

### November 11 authenticator replacement browser candidate

On isolated Next.js 16.4.5 webpack dev over `040dfac`, Chromium exercised the
actual EN/SW routes with synthetic API outcomes. Both returned 200, localized
metadata, noindex/nofollow, no-referrer and no-store. The tested UI covered QR
and manual key transitions, real clipboard, clean URL and browser storage,
incorrect code, cancellation, uncertain confirmation, 360px Swahili tab
concealment, locale changes and stale proof with inline TOTP. No unexpected API
requests or browser exceptions occurred. Next dev emitted a React script-tag
warning during the working language transition.
[Route verification](../../../../../docs/output/authenticator-replacement-2026-11-11/route-verification.json).

### Candidate source hashes

```text
676df7d3d6d6812fce6ff1b4cca2d3b60cde0b28d9770b996331adf4ff585861  src/features/authentication/authenticator-replacement.tsx
d77bed45a30963ea0eed48628a6c8438a436e70931ddf065ca0bc9562fe60d60  message-catalogs/authentication/replace-authenticator/en.json
438abe255b0488696ecfa318104100d7d7a53ee551e3ead78d606d4c0cc6cb77  message-catalogs/authentication/replace-authenticator/sw.json
```

### Commit follow-up

The second synthetic run confirmed 1/1/1/2 cumulative status reads through
direct entry, inline sign-in, challenge and verified state. Restart used the
fresh binding and asked for the password again. Uncertain confirmation kept
new/previous authenticator guidance and offered normal sign-in with recovery
code support, with one status GET and one confirm POST before the challenge.
A separate tab's session-change hint concealed the key during a held confirm
response, retained its success and sent no additional status request. All
three passed. The flow-store overlay included initial-status changes only.

#### Follow-up source hashes

```text
53d4ccbeb5d4978392559f4bdf68efb5c8455ddcf7d146e0c9e35611c910e0ee  src/features/authentication/authenticator-replacement.tsx
53fdacba609983ecb5ed681696fd2b648ea974ce38f176c6d4b140efc3f90bd9  src/features/authentication/flow-provider.tsx
533f83927f6cd0fbac5d837172e3354b9f0ca0c81e864dea596f6ed99fbbce15  src/features/authentication/flow-store.ts
1160c37c50e5cb8088a2bc26249ac749df89050c5ee6f1831511031819c5cdd1  src/features/authentication/session-change.ts
```

### November 11 authenticator replacement committed retest

The exact `c520618b0e2caf6aa3c644087011234565c91e55` archive repeated the
candidate checks and the three follow-up scenarios without environment files
or overlays. All passed in isolated loopback Next.js 16.4.5 webpack dev and a
disposable Chromium profile with synthetic API responses. The language
transition still emitted the dev script-tag warning. No uncaught browser
exceptions or unexpected API calls were recorded. Native verification and
production HTTP each have separate receipts. Hardware and deployed
acceptance remained open.
[Commit verification](../../../../../docs/output/authenticator-replacement-2026-11-11/commit-verification.json) ·
[Native retest](../../../../../docs/output/authenticator-replacement-2026-11-11/native-retest.json) ·
[Production HTTP](../../../../../docs/output/authenticator-replacement-2026-11-11/retest-production-http.json).

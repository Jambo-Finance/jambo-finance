# Authentication UI: execution and debugging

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
   import database/Auth server/SES modules. `authentication-flow.tsx` composes the
   feature for fixtures and reuse; actual product routes keep Next navigation ownership.
6. The maintained native client handles credentials/MFA/passkeys. The existing
   `/api/onboarding/[...action]` facade reads account setup/acknowledgement state.
   Its public URL is retained for compatibility; source uses account-setup names.

The store handles operation/read revisions, account/session changes, exact recovery
batches, pending plaintext and uncertain outcomes. Late responses cannot restore a
superseded account or overwrite newer state. It has no persistence/devtools layer.
A selected route is not authorization; protected resources still need current server
session, factor, staff/client and exact case access checks.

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
Auth/database/SES configuration. Local HTTP uses an explicit localhost origin;
selected ngrok HTTPS additionally uses `JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN` matching
the actual upstream port. Restart the coordinated server after an origin change
so singleton/cookies/redirect/passkey settings agree. Do not expose settings here.

`configuration/authentication-access.ts` checks exact localhost/ngrok/Nginx transport
and origin shapes before native runtime imports. `proxy.ts` applies admission to
Auth HTML before next-intl routing; standard Next config handles selected local
canonical redirects. Public homepage registration is a real locale Link. Native
Origin/CSRF, secure cookies, factors and rate limits remain enabled. Private Nginx
ingress, www/apex canonicalization, trusted visitor-IP attribution and actual deployed
settings acceptance are separate responsibilities.

Cookies/passkeys are origin/relying-party specific even when instances share the
development database. Shared encrypted factors require compatible Auth keys.
A localhost passkey does not become a tunnel/main-site passkey by changing a URL.

Verification mail uses `src/server/authentication/email.ts`, typed localized content,
`src/email/render.tsx` HTML/plain text and `src/server/email.ts` SES transport. Other
email template definitions do not enable their triggers. Password-reset mail now
uses the same callback/rendering/transport path with its own template. Fresh credential, recipient,
alias, feedback/suppression and actual delivery acceptance remain operational gates.
Normal product routes contain no captured-mail or fixture-account controls.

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
authoritative signed-out reread before normal sign-in. Email ownership is not MFA.
Legacy verification-link returns remain compatible; new resend uses a code.
OTP sign-in/reset/change-email and auxiliary code APIs remain closed.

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
`pnpm --filter @jambo-finance/web exec node tests/authentication/passkey-options-offline.mjs`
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

[Test instructions](../../../tests/authentication/README.md) own commands and their
limits. [Connected browser review](../../../tests/browser/README.md#connected-native-auth-and-cases)
owns disposable and explicit Neon modes. Do not infer current physical-device,
live-mail, deployed ingress or full recovery acceptance from source or old reports.

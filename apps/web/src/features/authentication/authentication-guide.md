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
canonical redirects. Public homepage registration is a real locale Link. Native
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
[Owner acceptance](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-owner-acceptance.md#password-reset-follow-up).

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

The policy/status/activity functions accept a server-selected staff/client value
or trusted selector callback; their default is staff. The callback runs inside the
same user lock as the read/write. Client callers use the approved15-minute idle/
one-minute warning profile; staff use five minutes/one minute. The existing staff
HTTP facade stays staff-only. Neither a function argument nor a status DTO grants
staff or case authority.

`own-account.ts` supplies a safe read-only own-account projection and neutral
session services. `account-session-policy.ts` adds retained Staff Workspace
membership to the legacy staff-profile timing check for these new consumers only.
Revoked membership still selects stricter timing; it grants no admission or role.
This composition requires schema0009 and runtime SELECT on its membership table;
missing schema or permissions fail closed. Existing Case/General Support selectors
keep their original dependency graph.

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
receipts go to ignored `test-results/authentication/`; preserve useful accepted
results before overwriting/clearing them. Reports are evidence for their exact source,
not a certificate for later renamed/changed files.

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
| ZeptoMail sender | Fake HTTPS responses check From, the Lark reply default, Auth Reply-To omission, tracking, acceptance and errors. Run `pnpm exec node --test tests/authentication/email-sender.test.mjs` from `apps/web`. | Synthetic requests only. Inbox and Lark receipt require live acceptance. |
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
pnpm --filter @jambo-finance/web exec node --test tests/authentication/session-policy-routes.test.mjs
pnpm --filter @jambo-finance/web exec node --test tests/browser/staff-session-request.test.mjs tests/browser/staff-session-http.test.mjs tests/browser/staff-session-controller.test.mjs
```

From `apps/web`, run a section by name:

```sh
pnpm exec node --test --test-name-pattern='Resource admission' tests/authentication/authentication-client.test.mjs
pnpm exec node --test --test-name-pattern='Legacy setup redirect' tests/authentication/authentication-client.test.mjs
pnpm exec node --test --test-name-pattern='Logout' tests/browser/staff.test.mjs
```

Omit the name filter to run its whole suite. `test:auth onboarding`
also runs these checks. The named passkey capability section in the Auth
client suite checks secure context, absent browser APIs, unavailable built-in
verification, probe failures, and the native method receiver with simulated
browser inputs.
Choose **Authentication → Passkey capability** from `pnpm test --menu`
to run the same section interactively.

The session-control wiring executes real route entries/dispatcher/facade with
explicit eligibility/database replacements. Exact body/method/Origin/Fetch Metadata
checks prove transport selection; they do not grant an identity or case permission.

Separate offline contract helpers retain recording-adapter/SQL coverage:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/session-reference-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/group-logout-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/passkey-options-offline.mjs
pnpm --filter @jambo-finance/web exec node tests/authentication/passkey-credentials-offline.mjs
```

These compile actual modules using existing tooling, block external network and do
not prove real PostgreSQL contention/rollback. Keep useful assertions distinct from
real database suites. Do not mistake a test loader's substitutions for production
connection selection. Test infrastructure has no product import path.

### Built-server configuration profiles

After a coordinated production build:

```sh
pnpm --filter @jambo-finance/web exec node tests/authentication/authentication-production.mjs
```

The runner checks configured enabled and unconfigured/denied pages/API methods,
locale-aware registration links and exact social artwork. It uses an owned brief
loopback host and fixed test inputs without successful native signup or live mail.
Inspect its actual selected modes/options before execution. Runtime production mode
alone no longer closes Auth. This is not Docker/VPS/ingress acceptance or evidence
that a real DB/mail configuration is ready. The separate error-page runner tests
native recovery and metadata limits.

### Browser, local and Neon boundaries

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

The client path is `authentication-client.ts` → `flow-store.ts` → `screens.tsx`. The client maps the stable API code to `native.emailCodeDeliveryUnavailable`; the memory-only Zustand store records `delivery-unavailable`. Registration still moves to email verification, where that state produces a persistent inline alert. For resend, the local action error and persisted state share the same message and are deduplicated. While retrying, the old error is hidden and the button says “Requesting a code…”. Only an acknowledged successful response replaces the error with the ordinary notice and starts the30-second success cooldown. Rate-limit handling retains its existing priority and Retry-After behavior.

The English message is “We could not confirm that your code was sent. Please request a new code.” The paired Swahili text is “Hatukuweza kuthibitisha kama msimbo umetumwa. Tafadhali omba msimbo mpya.” These are owned catalog entries, not hardcoded component text. The existing semantic error component supplies styling and `role=alert`. Selected Vale checks found no issues in the two new English units; this is not native Swahili approval.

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

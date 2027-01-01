# Jambo Finance Authentication Guide

Auth owns the localized sign-in, account setup and recovery pages in the
[Web route index](../../../README.md#sign-in-and-account-setup). Better Auth
verifies credentials, factors and sessions. Jambo Finance checks whether the
current session can use the destination or perform the requested operation.

## Configure and run

Use the pinned Node and pnpm versions and workspace builds in the
[project setup guide](../../../../../README.md#getting-started). From the
repository root, run:

```sh
pnpm --filter @jambo-finance/web dev
```

- Use the approved development database, Auth keys and ZeptoMail settings.
  The [Web environment template](../../../../../infrastructure/web.env.example)
  lists setting names. Keep values in private instance settings.
- For local development set `JAMBO_LOCAL_AUTH_ENABLED=true` and use one exact
  `BETTER_AUTH_URL`. For the selected HTTPS tunnel, set
  `JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN` to the actual local upstream. Restart the
  app after changing the origin. Cookies and passkeys use their configured
  origin and relying party. Shared encrypted factors require compatible keys.
- `NODE_ENV` selects framework mode. Auth opens on eligible, configured
  instances, including production HTTPS. Rejected or unconfigured ingress
  returns 404. The development signup allowlist is enforced before native
  account creation. Roles come from current server records.
  [Environment and signup contract](../../../../../docs/architecture/ARCHITECTURE.md#deployed-development-environment-contract).
- Apply saved migrations, including
  [the session access policy](../../../migrations/0008_session_access_policy.sql),
  through the reviewed
  [database procedure](../../../migrations/README.md). Auth mail uses
  localized templates and the shared ZeptoMail sender. Check inbox delivery
  and received headers separately from provider acceptance.
  [Auth inbox checklist](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/auth-zeptomail-inbox-checklist.md).

### Customer signup target

The released development site keeps the exact test-address list even when
Next runs in production mode. For a separate customer release, the owner
sets the server-only `JAMBO_CUSTOMER_RELEASE_TARGET` after verifying the
new database, restricted Web role and canonical HTTPS site. Its JSON
fields are `authOrigin`, `databaseHost`, `databasePort` (number),
`databaseName` and `databaseRole`. They must match `BETTER_AUTH_URL`
and the active `DATABASE_URL`, which uses `sslmode=verify-full`. The
target record contains no credential. Use an explicit database port or
leave `PGPORT` unset when using the default port. The customer deployment
uses no local Auth or TLS override settings.

`JAMBO_CUSTOMER_REGISTRATION_ENABLED` controls new signup independently of
the database selection. With a matching customer target, leaving the flag
unset or setting it to `false` holds signup for every address. Signup opens
only with literal `true` and a matching target. With no target, unset or
`false` keeps the development signup list. `true` without a target, a target
mismatch or an invalid flag value refuses signup. The signup route returns
`CUSTOMER_REGISTRATION_HELD` for a valid hold and `CUSTOMER_RELEASE_UNAVAILABLE`
for invalid settings, before loading Auth. The hold applies to signup only.
[December 14 signup hold verification](../../../../../docs/output/.tmp/customer-registration-hold.hLRQKg/verification.json).

Auth and the standalone release checker share the same matcher in
[`customer-release-target.mjs`](../../../scripts/customer-release-target.mjs).
Copy that file beside `check-runtime.mjs` in the image so the checker can
load it before opening a database connection. The checker separately checks
the deployed origin, runtime settings and database permissions. The exact
two files passed an offline check in that layout.
[Standalone verification](../../../../../docs/output/.tmp/customer-target-layout.bvXPZb/verification.json).

Customer signup uses ordinary native email and password registration,
email verification, authenticator setup and recovery-code acknowledgement.
Account creation grants no Staff, founder, signer or case permissions.
Use a fresh customer database and separate Auth and ZeptoMail credentials.
The owner verifies the actual database endpoint, role privileges, migration
history and empty Auth state before switching. In particular, no test
accounts, sessions, outbox messages or test credential files are imported.
Verification and reset mail use `accounts@jambofinance.com` through the
approved `jambo-finance-primary-mailer` Agent, with no Reply-To. After the
owner switches the release and authorizes sends, check one verification
and one reset in the inbox on that release.
[Environment and release rules](../../../../../docs/architecture/ARCHITECTURE.md#deployed-development-environment-contract).

Run `pnpm test authentication-client signup-policy` and `pnpm test
authentication-client routes` for the release gate. `pnpm test
authentication-client production-customer` needs the existing disposable
PostgreSQL tools and a schema that matches the registered migrations. It
exercises the mounted production-mode handlers with fictional accounts,
captured email and an owned Unix-socket database. The socket fixture uses
the existing synthetic signup adapter. The separate signup-policy check
exercises the real release gate. This evidence does not cover a deployed
browser, the selected TLS database or live email delivery.
[December 10 verification](../../../../../docs/output/.tmp/auth-customer-release-c9m1abcr/verification.json).

## Sign-in and account setup

- **Password and authenticator.** A pending two-factor challenge follows
  password verification. Native verification completes sign-in. Reopening
  a valid, setup-ready session resumes its allowed destination. Full sign-in
  is required to clear an idle or manual lock.
- **Passkey.** The native ceremony requires user verification. A supported
  secure context can offer a nearby device or a security key when built-in
  verification is unavailable. The same button offers **Use another device**
  after cancellation or rejection. The browser controls its chooser.
- **Setup.** Verify email, sign in, verify an authenticator, acknowledge the
  current recovery-code batch and choose whether to add a passkey. The last
  step finishes setup. The legacy `/setup-complete` route follows the validated
  continuation or localized Account. Staff invitations still require explicit
  acceptance.
- **Return destinations.** Explicit protected links keep their validated
  destination. Interrupted Client work can carry a short-lived, same-tab hint
  with the original account and exact draft. The resumed page rechecks the
  viewer and resource. Confirmed denial returns to Dashboard and a transient
  failure stays retryable. Ordinary Client session recovery defaults to
  Dashboard.

On December 15, a fictional customer completed setup, used Dashboard Start
to create one draft, and used Lock now. The locked session was refused a
direct read. A fresh password and authenticator sign-in reopened the same
draft URL and revision. The isolated phone-sized Chromium check used
captured mail. It ended before any upload or Send. During the run its
source stayed pinned. `intake-handler.ts` has a different hash in the
working checkout. [Browser verification](../../../../../docs/output/.tmp/signup-lock-return-7cs8w5un/verification.json).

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

### Private links for the December sprint

The private file-request link returns to
`/dashboard/tax-filing-cases/<caseId>/requested-files/<requestId>` after
localized sign-in. Both IDs must be UUIDv4 and the path accepts no query.
The spouse returns to Dashboard with the exact case, return version and review
revision. Auth uses Dashboard's shared selection validator. Case checks the
current recipient and request. The signer page checks that spouse's permission
for the approved copy. The sign-in destination carries no secret or grant.

On December 10, `pnpm test authentication-client route-provider` passed 45
checks. The two new checks confirm that English and Swahili sign-in completion
keeps the exact destination and rejects malformed or extra values. Scoped lint
and TypeScript passed after adopting Dashboard's shared file-request URL builder.
The mounted pages and their current-recipient and
signer refusals still need the owning teams' joined fictional rehearsal.
[Auth check log](../../../../../docs/output/.tmp/auth-private-links-2026-12-10.VTTnov6i/routed-authentication.log).

### Signup email verification

Signup sends a six-digit code through Better Auth's email verification plugin.
A code expires after five minutes and allows three wrong guesses. Resend has a
30-second per-email cooldown alongside the native IP limit. A denied resend
leaves the current code usable. Opening the verification form sends no mail.

Creation can succeed even if the send is unconfirmed. A user can enter an
arriving code or request a resend after the cooldown. Successful verification
leaves the user signed out. If the native verification succeeded and the status
read failed, **Continue to sign in** retries that read without sending or
verifying again. The pending receipt stays in the mounted flow. Legacy signed
verification links still work. Email verification grants no factor proof.

### Retrying or restarting sign-in verification

A native Retry-After pauses both authenticator and recovery-code submissions.
Expiry or attempt exhaustion ends the challenge. Restart asks for the password
again and preserves the safe destination. Unknown outcomes stay uncertain.
[Retry and restart checks](../../../../../docs/output/.tmp/challenge-retry-2026-11-20/review.json).

### Recovering from an interrupted Auth request

HTTP requests have a 15-second deadline through response parsing. Each passkey
HTTP step uses that deadline separately from the device prompt. The client
preserves uncertain outcomes for reconciliation. It avoids automatic retries
and prevents older responses from replacing newer flow state.
[Network recovery checks](../../../../../docs/output/.tmp/auth-network-recovery-2026-11-20/review.json).

## Password reset

Use the localized forgot-password and reset-password pages. An existing session
can open the reset link. The request gives a neutral response, with the same
wording for existing and unknown accounts. Native validation enforces expiry and
single use. Missing, malformed or repeated link parameters make the link unusable.

A confirmed reset changes the password, revokes native sessions and clears
pending MFA challenges. It keeps enrolled authenticators, recovery-code batches
and passkeys. Then sign in normally. An uncertain response clears the form and
offers ordinary sign-in or a new link. Reset HTML is private and uncached, and
the flow sends no referrer containing the link token.

## Authenticator and recovery codes

### Recovery-code acknowledgement

Save acknowledges the **exact current batch** for the same account and session.
A confirmed matching receipt clears the displayed codes and opens optional
passkey setup. A missing, uncertain or mismatched receipt triggers one status
read for reconciliation. Plaintext codes and setup QR data stay in memory.
Reload or a lost batch resumes from server facts and may require explicit
regeneration. Regeneration requires the current password, an unlocked session
and authenticator or user-verified passkey proof from the last five minutes.

### Restricted recovery-code sign-in

Clients with a verified email and acknowledged recovery codes can replace a lost
authenticator in either of two ways. A current password and an unused recovery
code open a restricted session, even after a password reset. Without a recovery
code, the signed password challenge must still be active and the server must
establish that the password predates the first retained sign-in. A password
reset through the same inbox cannot establish that proof.

Both paths require an explicit email request, the emailed code, the current
password and a code from the new authenticator. Neither grants case access.
The email code lasts up to ten minutes, bounded by the sign-in proof. Resends
wait one minute. Both paths and all tabs share three sends and five failed
answers per fifteen minutes. Successful replacement revokes old sessions,
pending sign-in challenges and previous recovery codes. Sign in again and
save the new recovery codes before continuing to the validated destination.

Use `pnpm test support-db self-recovery` with disposable PostgreSQL for the
production-mode access checks and captured mail. Use `pnpm test authentication-client`
with `browser-recovery-code` or `browser-sign-in-help` for the isolated English
and Swahili screens. The [private release check](../../../../../docs/output/.tmp/auth-hosted-recovery.xLEz6h1P/verification.json)
records the results, limits and cleanup. Live delivery and hosted timings remain separate.

### Replacing an authenticator

Use localized `/replace-authenticator` with the current password and recent
authenticator or user-verified passkey proof. The server binds the encrypted
pending setup to the current session and authenticator version, expires it at
the applicable deadline and ends it after five wrong codes. Confirming the new code
commits the new version and revokes existing native sessions atomically. Recovery
codes and passkeys carry over. An uncertain confirmation leads to normal
sign-in and reconciliation. The active authenticator's secret stays private.

### Manual recovery after losing every sign-in method

Localized `/get-help-signing-in` helps customers find saved methods or contact Support. A ticket leaves
credentials and sessions as they are. Ticket email verification proves access
to that ticket. The exact-account ownership and reviewer process is still an
open decision. [Requirements Q-011](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#152-open-decisions-required-to-finalize-implementation).

## Server behavior

### Follow a request

| Layer | Source |
| --- | --- |
| Localized route and instance admission | [Web route index](../../../README.md#route-index), [page origin](page-origin.ts), [ingress policy](../../configuration/authentication-access.ts) |
| Screen, continuation and mounted state | [Route mapping](routes.ts), [flow provider](flow-provider.tsx), [flow store](flow-store.ts) |
| Native operations and current setup facts | [Auth client](authentication-client.ts), [server composition](../../server/authentication/server.ts), `/api/onboarding/[...action]` |
| Session and destination authority | [Current session](../../server/authentication/current-session.ts), [session access](../../server/authentication/session-access.ts), then the owning resource service |

The development preview uses synthetic state. Production forms use the native
client. Keep English and Swahili wording in the Auth message catalogs and preserve
the existing private flow state and localized navigation.

### Current session facts versus resource access

A native session establishes identity. The resource service checks current
setup, factor binding, time limits, and the relevant role or record grant.
Resolve the native session before the caller's transaction. Use its supported
binding to recheck the exact session inside the transaction, including after
domain lock waits and before completion. Route state and browser timestamps
carry no authority.

The native session, retained reference and sign-in policy commit together.
Initial enrollment rotation keeps the original sign-in group and its deadlines.
Successful factor verification binds proof to the current authenticator version,
the exact recovery batch when applicable, or the verified passkey row. Verify
using the maintained library, and record proof with PostgreSQL time in the same
transaction. See the [current-user contract](../../../../../docs/architecture/ARCHITECTURE.md#current-user-guard-and-case-access-handoff).

Current policy gives Clients, founders and Workspace Admins 30 minutes of idle
time, ordinary Staff 15, and all accounts an eight-hour absolute limit. The
warning starts two minutes before the earliest deadline. PostgreSQL sets the
deadline. The shared session controller keeps a single recent activity intent
through a busy request or a 30-second throttle window; a fresh same-session
read can reconcile one interrupted or conflicted renewal. A pending intent is
discarded on concealment, account or policy change, manual lock or confirmed
expiry. Trusted visible pointer, keyboard, submit, wheel and touch input can
renew; automated polling and processing progress cannot. Routine renewals do
not reload peer tabs; each tab reads current server policy on return or at its
deadline. **Keep working** and **Lock now** remain explicit controls. Confirm
logout through server revocation. See the [Staff session controls](../staff-workspace/README.md#staff-session-controls).

An original document download requires an exact custodian grant and a verified
authenticator or passkey from the last fifteen minutes. Ordinary activity does
not restart this download clock. The Case service checks the same deadline
again after reading the file and checks the current file version and grant
before returning the original. The sign-in required for the download uses the
existing Staff dialog once the export route is available. After the same Admin
signs in again, restore the selected file and let the Admin choose **Download**.
Refresh access to that file before sending any bytes.

The December 9 checks confirmed the export deadline before and after reading
the file. The browser also recovered a submitted correction whose reply was
lost. After signing in, Dashboard showed the saved request and the same receipt
without submitting it again.
[Verification](../../../../../docs/output/.tmp/auth-original-download-2026-12-09.d2ch07um/verification.json).

The December 7 joined local check passed 28 session-controller, 85 Account,
127 Staff and 15 redirect checks plus strict Web types. On the usual ngrok app,
trusted input produced a trailing accepted renewal and current access survived
overlapping tab activity. The 20 warm navigations in each direction between
Dashboard and Account had p95 of 265 ms and 1.600 s, respectively, with no
failures. The owner then approved one fictional upload in the empty Frasd
income-record slot of the development draft. The file was received, passed
file checks and remained present after reload alongside both earlier receipts;
the server accepted a trailing activity renewal during the upload flow. There
was no sign-out or Send. Role-specific elapsed idle expiry and physical-device
acceptance remain open. See the [joined verification record](../../../../../docs/output/.tmp/auth-activity-session-2026-12-07/integration/verification.json).

### Passkey enrollment and management

Account passkey changes require a current unlocked session, a full sign-in
within five minutes and a recent strong factor. Settings enrollment binds both
native requests to the displayed account and session. The server rechecks
admission after locks and native work. A restricted recovery session has no
credential-change authority.

Account Security uses `/api/account/passkeys` and its owned-credential routes.
A confirmed deletion revokes the saved key. Removing the key used by the current
session invalidates that proof, and Account reconciles the session state. Entries
shown by a password manager may require manual removal. Use the named native
and Account checks below for these boundaries.

## Verification

Run from the repository root with the pinned runtime and installed dependencies.
Use `pnpm test --menu` to browse shared checks and
`pnpm --filter @jambo-finance/web test:auth --menu` for native Auth. Enter cancels
the menu without starting a fixture.

### Main runner

```sh
pnpm --filter @jambo-finance/web test:auth --help
pnpm --filter @jambo-finance/web test:auth challenges
pnpm --filter @jambo-finance/web test:auth recovery-codes
pnpm test authentication-client routes
```

The native Auth route returns a private `503 AUTHENTICATION_UNAVAILABLE`
when its module, server factory or context fails to load. The focused
offline check reproduced all three failures and confirmed the response
omits internal details and cookies. Reset links still use `no-referrer`.
[December 14 route verification](../../../../../docs/output/.tmp/auth-setup-unavailable.DILxvp/verification.json).

Native selection names are `all`, `verification`, `cancellation`, `replacement`,
`challenges`, `versions`, `session`, `recovery-codes`, `logout`, `passkeys`,
`password-reset`, `email-otp`, `account`, `onboarding`, and `policy`.
`onboarding` is the existing selector for account setup. Native selections
require PostgreSQL tools and use private, disposable Unix-socket clusters.
`AUTH_TEST_POSTGRES_BIN` can point to installed tools. The runner installs
nothing and uses synthetic settings. See the [database fixture guide](../../../tests/database/README.md).

### Named client and route checks

Pass the section after `pnpm test authentication-client`.

| Area | Sections |
| --- | --- |
| Route, ingress and continuation | `routes`, `ingress`, `redirects`, `continuation`, `route-provider`, `legacy-setup-redirect`, `session-redirects` |
| Setup and client recovery | `flow-store`, `network-recovery`, `account-setup`, `onboarding-server`, `signup-policy`, `synthetic-signup` |
| Email and reset | `email-verification`, `email-code`, `email-transport`, `web-email-sender`, `password-reset`, `reset-email`, `staff-reset-bridge` |
| Passkeys and admission | `passkey-capability`, `passkey-options`, `passkey-credentials`, `native-options`, `resource-policy`, `resource-admission`, `session-reference`, `group-logout`, `reauthentication-dialog` |
| Isolated browser | `browser`, `browser-recovery-code`, `browser-acknowledgement`, `browser-email-verification`, `browser-sign-in-help`, `dialog-review` |

The [shared menu](../../../tests/authentication/run.mjs) lists every selector.
Account passkey writes have a separate `pnpm test account passkey-management`
selection.

### Password reset email and Staff bridge

```sh
pnpm test password-reset email
pnpm test password-reset staff-bridge
```

These checks exercise localized email and the Staff reset bridge with captured
mail and isolated fixtures. Native password reset uses the `test:auth
password-reset` selection. See the [Staff service guide](../../server/staff-workspace/README.md).

### Built-server configuration profiles

After a coordinated production build, `pnpm test authentication-client
production` checks Auth route admission and denial, locale links and metadata on
an owned loopback server. For database request tracing, use
`pnpm test authentication-client database-trace`. Its native opt-in requires
an empty, owned PostgreSQL 18 loopback fixture.

### Browser, local and Neon boundaries

Browser selectors use installed Chromium or Chrome and isolated fixtures.
See the [connected browser walkthrough](../../../tests/browser/README.md#connected-native-auth-and-cases)
for the disposable database and separately approved development Neon modes.
Native and synthetic checks establish different coverage. Report hardware,
live inbox, deployed ingress and current browser timing only when measured.

## Dated verification

### November 10 OTP delivery and account setup

See the [OTP delivery and setup receipt](../../../../../docs/output/client-account-c1-2026-11-09/otp-delivery-ux-result.json)
for the original delivery and continuation changes.
The later status-recovery fixture has its own
[November 21 verification](../../../../../docs/output/.tmp/auth-email-verification-recovery-2026-11-21/review.json).

### November 11 authenticator replacement browser candidate

See the [isolated route and UI checks](../../../../../docs/output/authenticator-replacement-2026-11-11/route-verification.json)
for the candidate and its scope.

### November 11 authenticator replacement committed retest

The committed retest used synthetic Chromium responses. Its source, native
fixture and HTTP checks have separate receipts.
[Commit verification](../../../../../docs/output/authenticator-replacement-2026-11-11/commit-verification.json) ·
[Native retest](../../../../../docs/output/authenticator-replacement-2026-11-11/native-retest.json) ·
[Production HTTP](../../../../../docs/output/authenticator-replacement-2026-11-11/retest-production-http.json).

### Sign-in round-trip budget — November 13

The matched run measured in-process sign-in on restricted development Neon.
The password-plus-authenticator path remained above the two-second target.
The archived guide below has the statement counts and timing tables.

### Exact-session admission and warm browser timing — November 15

The isolated Chromium comparison used synthetic accounts on disposable
PostgreSQL. The archived guide below has the source pin and per-action timings.
Use the [current timing contract](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#interactive-response-time)
for a new measurement.

For recovery acknowledgement, use the
[native timing receipt](../../../../../docs/output/.tmp/authentication/recovery-code-acknowledgement-native-2026-11-16.json)
and [hosted comparison](../../../../../docs/output/.tmp/authentication/recovery-code-acknowledgement-ngrok-2026-11-16.json).
Account investigation details are in the
[initial admission](../../../../../docs/output/.tmp/auth-account-initial-guard-2026-11-20/review.json) and
[foreground activity](../../../../../docs/output/.tmp/auth-account-activity-2026-11-21/review.json)
receipts. The [native database trace](../../../../../docs/output/.tmp/auth-intake-trace-2026-11-21/review.json)
and [route-entry trace](../../../../../docs/output/.tmp/auth-route-entry-trace-2026-11-21/review.json)
describe their isolated scope.

The earlier guide retains the complete investigation notes and source hashes.

```sh
git show 191bcb97:apps/web/src/features/authentication/authentication-guide.md
```

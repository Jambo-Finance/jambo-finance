# Server authentication: session policy and factor proof

The November 7 session-policy increment keeps Better Auth1.7.11 responsible for
password hashing, verification, factor secrets, one-use recovery codes, passkey
signatures and cookies. Application code owns the additional question: **may this
current session perform this particular operation now?** The configured-instance
access boundary supports local/ngrok and deployed HTTPS. The first server hook
enforces the selected exact development signup list before native account creation.
This access change applies no SQL; the current learning checkpoint owns database
migration and live-deployment status.

## Signup email verification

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

## Follow a sign-in through the code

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

## What verified factor proof means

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

## TOTP and recovery boundaries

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

## Why passkeys have a transaction wrapper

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

Passkey deletion uses the same user-first authorization order, locks its exact
target and rechecks after the target wait. An authorized deletion of the current
sign-in key can succeed; subsequent protected requests fail because their bound
key no longer exists. Deletion is not silently undone by a post-delete proof check.

`passkey-management.ts` lists only owned row IDs, names and creation dates.
An opted-in DELETE can return the deleted WebAuthn credential ID and RP ID
with the confirmed receipt. The native wrapper captures the ID from the same
locked ownership read and releases it after commit. The browser uses it once
for `signalUnknownCredential`, outside the removal confirmation and without
another HTTP request or SQL query. Apple platforms skip the signal while the
[cross-account Apple Passwords report](https://bugs.webkit.org/show_bug.cgi?id=322267)
is open. Other platforms require a secure context and support for the API.

## Current session facts versus resource access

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

## Reading migration0008

The draft creates `sign_in_policy`, adds the three private proof bindings and
installs their consistency constraint. Before that stricter constraint it clears
legacy method/time proof. Old proof has no reliable generation/key provenance,
so the migration does not guess it. It also does not manufacture policy/activity
windows for old sessions: a full sign-in is required.

Run the target-specific preflight, permissions and cutover only after selecting
that rollout. Generating SQL, disposable-database tests and a passing build do
not apply it to an existing local database or Neon.

## Debug from the failing boundary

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

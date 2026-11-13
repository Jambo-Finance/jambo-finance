# Guarded historical local case preparation

This operator script targets the exact reviewed owner-local 0007 PostgreSQL
snapshot used by the earlier browser milestone. It is not the current connected
launcher, nor permission to weaken its validator or operate on newer data. The
current disposable and explicit Neon modes are in the
[connected browser guide](../tests/browser/README.md#connected-native-auth-and-cases).

Within that historical target it prepares case runtime permissions. It reuses the current migration history, native
Better Auth account/session operations and controlled founder-provisioning tool.
It does not apply migrations, expose application routes, send email, configure
Neon or change Auth tables, Auth permissions or authentication policy.

From `apps/web`, the default command is a database-enforced read-only preview:

```sh
pnpm exec node scripts/prepare-local-tax-filing-cases.mjs
```

Explicit local permission application is:

```sh
pnpm exec node scripts/prepare-local-tax-filing-cases.mjs --apply
```

The helper requires the exact application URL shape for `jambo_web_local` at
`127.0.0.1:5433/jambo_finance_development`, supplied by the existing private
`.env.development.local`. It never prints that URL or password. A separate Unix
peer connection verifies the actual repository-local cluster directory, exact
eight migration hashes/timestamps, expected14 migration-owned tables and restricted
runtime role. Any remote, differently named, broad-permission or schema/history
target fails closed. Current migration bytes determine the expected hashes; this
is not an independent review of changed migration source.

Physical schema is separately pinned to the reviewed local0004–0007 verification
receipt and that receipt's exact SHA256. All14 tables' columns, types, positions,
defaults/nullability, validated constraints/FKs, indexes, relation identities,
ownership and RLS settings must match. Noninternal trigger definitions and their
function source are inspected; the reviewed target has no such triggers, so any
addition fails closed. Auth table/column ACLs also retain their reviewed values.
Case ACLs alone may move from the empty profile to the selected runtime profile.
The local operator helper requires that owner-local receipt; application runtime
and CI do not import this script or depend on excluded documentation.

Apply changes only six case tables: SELECT on all six; INSERT on the five record
tables other than `staff_access`; narrow case-counter/grant-revocation UPDATE;
and `staff_access.updated_at` UPDATE solely for existing row-locking queries.
PostgreSQL needs UPDATE privilege on a column for those locks. Eligibility,
management, retained message and audit updates/deletes stay denied. These are
trusted-server SQL permissions; per-account access still belongs to case services.
Existing Auth-column privileges are compared before and after and never modified.

The exported `seedSyntheticAccounts({auth, origin, takeVerificationUrl, settle,
onProgress, onNativeRequest})`
is for the loopback browser runner. It first requires the local database's14 tables
to be empty. Native signup, captured verification-link handling and native signin
create two clearly named development founders, one client and one staff account using unique
`example.invalid` addresses. Passwords are generated in memory and not returned.
`takeVerificationUrl(email)` supplies an in-memory captured URL; no real transport
is invoked by this helper. `settle()` drains the runner's captured background mail.
The caller must inject captured transport and block external network requests.
`onProgress` receives an IDs-only recovery scope before native writes and after
each created account; it also records the exact native request paths and generated
documentation IPv6 addresses. The runner must save it privately before continuing.
An ambiguous failure performs an exact-email lookup for the planned synthetic
addresses, records discovered IDs and fails closed. No password, token or cookie
is present in those progress events. `onNativeRequest({ip,path})` runs before each
native handler invocation, including verification, so the runner can compute the
installed library's normalized rate-limit key and persist ownership before dispatch.

The result includes `runId`, `founderRequestId`, `staffRequestId`, `founders`, `client`
and `staff`; each
account has `userId`, `email`, `name`, the native request `cookie` header and exact
native `setCookies` response strings. Treat that object as credentials. Never log,
serialize to receipts, commit or return it in a browser JSON response. A controlled
loopback runner may forward native Set-Cookie headers without constructing its own
authentication cookies. No public fixture-account selector is authorized.

`provisionSyntheticFounders({accounts})` accepts only the exact account object
created in this process. It checks that the database contains exactly those four
accounts. It creates a temporary restricted LOGIN with a generated password,
previews and invokes the existing `provisionFounders` core, then removes the
temporary role and its privileges. This local operator uses the tightly bounded
`loopback` transport because Unix peer authentication cannot log in as another
restricted role. It grants support handling/management only; document, identity,
preparation, export and signing capabilities are not created.

`approveSyntheticStaff({accounts, auth, origin})` is a local fixture operation,
not a public staff-administration API. After the actual founder bootstrap, it
checks those founders and the native current founder session under row locks,
then creates one support-handling staff row without management capability. Lock
order is ordinal-sorted Auth users, the actor's native session, then staff rows;
database wall-clock expiry is checked after waits and again before commit. A
`staff.approved` audit records the real synthetic founder's account/session and
the generated request ID. No ordinary account can request approval through a route.

Synthetic records are retained for browser testing. A failed run can leave partial
synthetic records; the helper refuses to overwrite them or restart against a
nonempty database. The owning runner must retain private run identity, inspect
partial outcomes and arrange explicitly scoped cleanup. This helper does not
truncate tables or silently repair partial Auth/provisioning state. The owning
runner retains a private0600 IDs-only recovery manifest. The exported
`cleanupSyntheticAccounts({accounts, caseIds, verificationIds, rateLimitKeys})`
requires the current in-memory fixture object, locks and checks those exact users
and client-created cases, and refuses foreign participants/audit references. It
removes only their case rows, audits, eligibility, session references and accounts;
Auth cascading deletes remove their native sessions/credentials. Supplied rate-limit
keys must be recorded from actual native calls, and the helper independently bounds
them to this run's generated account IPs and the four supported signup, verification,
signin and signout paths using Better Auth's installed `normalizeIP` and
`createRateLimitKey` functions. Unproven verification IDs are currently rejected;
the first browser flow does not enroll factors or create their challenges. A crash-recovery manifest
supports operator investigation; it is not accepted as automatic cleanup authority.
Runtime permissions remain prepared after synthetic-record cleanup.

## Accounts created through the real browser UI

`beginSyntheticBrowserRun({origin,onProgress})` first inspects the same exact local
database and requires all14 tables empty. Its opaque, process-owned run handle is
not reconstructible from a JSON run ID. `origin` must be an exact HTTP origin for
`localhost` or `127.0.0.1` with an explicit nondefault port; the database remains
the fixed127.0.0.1:5433 target. `getSyntheticBrowserPlan(run)` exposes only four
frozen test descriptors: `key`, unique `example.invalid` email, synthetic name and
documentation IP. These descriptors help fill normal forms; they do not select
an authenticated user or confer founder authority.

The host calls `recordSyntheticBrowserRequest({run,key,path})` before dispatching
each actual native request and overwrites the forwarded IP with the returned
host-owned `ip`. The result also includes the canonical `path` and installed
Better Auth `rateLimitKey`. Only the explicit signup, signin, verification,
signout, session, TOTP and passkey endpoint allowlist is accepted, with either the
native path or its exact `/api/auth` prefix. Unknown paths, query strings, extra
fields and caller-provided IPs fail closed. The host must derive `key` from the
private test plan/request identity, not use it as an account or permission flag.

After actual UI onboarding, `registerSyntheticBrowserSession({run,auth,headers})`
resolves the real verified native cookie and checks its user/session/token tuple
against the inspected local database. Email must match the private plan. Stored
TOTP/authenticator state, acknowledged current recovery batch and a native
TOTP/passkey factor result must be present; recovery-code sessions are rejected.
This is a controlled test admission check, not full production factor-generation,
idle or recovery-resource policy. Native session resolution occurs before SQL
inspection. The helper's own get-session lookup uses a separately tracked private
documentation IP. It returns only `{key,userId,email}`; cookies remain in memory.

Registration refreshes credentials for the same stable account ID after a real
new signin; it does not require an earlier, signed-out session to remain live.
`completeSyntheticBrowserRun({run})` requires all four distinct registered,
verified planned accounts and returns a new frozen `ownedAccounts` capability for
the existing founder provisioner and staff approval. After signing founder one
back in, register that new session and call completion again before staff approval.
Completion itself does not require the other three old browser sessions to remain
live. There is no fixture account-selector or cookie-injection operation.

Call `observeSyntheticBrowserVerification({run})` after every native handler,
including the pending-TOTP signin response. It discovers only exact planned-email
accounts, records TOTP identifiers whose values identify those accounts and the
exact derived attempt/OTP identifiers, then remembers row IDs internally. It may
also recognize registration challenges with an owned `userData.id`. It does not
claim anonymous passkey-authentication challenges. Progress callbacks receive IDs,
counts and request scope, never challenge values, tokens or cookies.

`cleanupSyntheticBrowserRun({run,caseIds,rateLimitKeys})` works for partial and
unverified signups without pretending all four accounts completed onboarding.
The host must stop request admission and drain in-flight native work first. Cleanup
closes the run to new dispatch/registration, rediscovers exact planned-email
accounts and uses the same row-lock, case-creator, participant and audit-reference
checks as legacy cleanup. Rate keys must have been recorded by this run; omitted
keys default to that internal set. Verification rows are deleted only from the
internally observed ID/identifier map; supplied verification IDs are rejected.
Cleanup refuses ID substitution or foreign references and never truncates tables.
The IDs-only progress callback must be persisted privately before continuing so
partial failures have a recovery scope; a serialized manifest remains evidence,
not automatic cleanup authority.

From the repository root, run the offline fixture checks:

```sh
pnpm test synthetic-browser
pnpm test synthetic-browser targets
pnpm test synthetic-browser ledger
```

Expect eight passing checks in the full suite, three in the target guards
and five in the browser ledger. These checks do not connect to a database.
Use `pnpm test --menu` to select either section interactively.

Real browser/database verification and destructive race tests are separate
evidence. Completing this local fixture does not approve public Auth/case routes,
staff idle/MFA/recovery policy, real founder accounts, live mail or production.

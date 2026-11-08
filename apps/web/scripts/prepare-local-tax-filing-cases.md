# Local tax filing case preparation

This operator script prepares the existing development PostgreSQL database for
the first real browser workflow. It reuses the current migration history, native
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

The pure guard tests do not connect to any database:

```sh
pnpm exec node --test tests/database/local-tax-filing-cases.test.mjs
```

Real browser/database verification and destructive race tests are separate
evidence. Completing this local fixture does not approve public Auth/case routes,
staff idle/MFA/recovery policy, real founder accounts, live mail or production.

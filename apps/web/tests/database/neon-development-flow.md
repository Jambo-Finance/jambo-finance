# Opt-in Neon development acceptance

This operator test runs real Better Auth 1.7.11 and the current tax filing case
services against the specifically pinned, reviewed **development** Neon database.
It is separate from public application routes and the owner-local database.
No arguments, or `--help`, prints usage without reading private inputs or connecting.

The runner requires an explicit operation and absolute reviewed input paths:

```sh
pnpm exec node tests/database/neon-development-flow.mjs \
  --run-synthetic \
  --plan /ABSOLUTE/PATH/TO/proposed-neon-plan.json \
  --secrets /ABSOLUTE/REPOSITORY/.env.neon-development-roles.json
```

Run from `apps/web` only after the owner-authorized release and root review of
this driver. The private credentials must be the root's ignored, owner-only
`0600` file. The imported development connector pins the project, endpoint,
database and role composition; this driver accepts no arbitrary database URL,
role, password, cloud project, live email recipient or application configuration.
Do not run it concurrently with any other writer. Its direct-connection advisory
lease serializes cooperating copies, and the full application baseline must be
empty. A lease cannot prevent an unrelated administrator from writing.

Before the first synthetic write, the existing read-only preflight verifies the
reviewed physical schema, owners, nine migration hashes, operator/runtime roles,
effective privileges and TLS. An additional check requires exactly fifteen public
application tables plus the journal, no `neon_auth` relations, and zero application
rows. Migrations, grants and real founder provisioning are outside this runner.

The runtime pool connects through the pinned pooler with at most four clients.
Every physical client verifies its actual TLS socket and hostname. Three held
read-only transactions prove independent backend assignments; an interactive
Drizzle transaction proves one backend across a real savepoint rollback. This is
actual pooled evidence, distinct from local PostgreSQL rehearsal.

Five GUID-prefixed `.invalid` actors complete native signup, captured email
verification, password sign-in, TOTP setup and exact recovery acknowledgement.
The original Auth hooks, database limiter and session policy remain active. A
software WebAuthn ceremony additionally checks registration, counter advancement
and exact credential-bound proof; it does not prove a phone, biometric prompt or
hardware authenticator. All verification mail stays in process memory.

The two synthetic founders use the real restricted founder operator. A separate
synthetic staff approval takes ordered user locks and rechecks the current
founder session on the migrator transaction. Client creation/retry, founder-only
names/roles/picker, assignment, client/staff conversation history, repeat reply,
grant revocation and native logout use the actual services and explicit current
resource policy. The repeat reply discards its first receipt in the driver; it
does not inject a real network failure. A direct migrator holds the staff user
lock and deletes exactly one synthetic native session while a pooled reply waits.
The runner requires an observed `pg_blocking_pids` wait, then denial with unchanged
message/counter/audit state. Unsupported runtime writes must fail with `42501`.

The test loader replaces only the database entry with the caller-owned Drizzle
object, captures the email transport and supplies Next background-task completion.
It reads neither `DATABASE_URL` nor the application's cached database. Its
temporary Auth origin/secret are restored when closed; no persistent application
environment changes or HTTP server are created.

Before requests, a private `.local/neon-synthetic-*` manifest records planned
emails/IPs, operation UUIDs and rate-limit keys. A wrapper around the real native
verification creator records only returned IDs and identifiers, never values.
Cookies, tokens, passwords, OTP secrets, recovery codes and message bodies stay
out of the manifest and report. The native database work remains real.

Cleanup runs after request/pool shutdown, including after a failed check. It
rediscovers only exact planned emails, validates their opaque IDs, checks both
directions of case/audit references and locks users in sorted order. It deletes
owned audit rows, messages, grants, memberships, cases and staff eligibility,
then the owned users and their cascading Auth records. Verification deletion
requires its observed ID/identifier pair; limiter deletion uses only recorded
keys. There is no truncate or broad deletion of remaining records. Missing
ownership evidence, unexpected references or ambiguous auxiliary writes stop
cleanup rather than expand it. Any leftovers cause explicit failure and retain
the private manifest for bounded recovery.

A successful result requires every application table empty again and a repeated
full preflight matching the original schema, owners, roles, privileges and history.
The report contains passed check names, TLS metadata, deletion counts and explicit
limits. It never establishes public UI, live mail, real founder access, hardware,
memory, throughput or complete production readiness.

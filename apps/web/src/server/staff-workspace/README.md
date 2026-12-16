# Staff Workspace authority

This module adds server-owned workspace membership for the two selected internal
roles, `admin` and `staff`. Better Auth still owns accounts, credentials, native
factor ceremonies, recovery and sessions. Signup never assigns workspace access.

`readWorkspaceAdmission` requires current native email/security setup, current
factor evidence, server-selected idle/manual/absolute policy and an active
workspace membership. Initial Admin membership additionally requires
the retained, exact support-founder bootstrap evidence. No public function creates
an Admin or promotes a Staff member. Admission's conversation capabilities come
from current `staff_access`, with management additionally requiring Admin; the case
backend still checks retained founder evidence and each case/grant itself.
`assertCurrentWorkspaceStaff` is the eligibility-only callback for native
status/activity/lock transport. It checks current native identity and active
membership, while allowing the policy reader to return safe locked/setup-required
states. It does not authorize protected content or replace resource admission.

Shared Auth policy gives current founders/Workspace Admins a30-minute idle window
with warning at29 minutes; ordinary Staff retains five minutes/warning at4 and
clients fifteen minutes/warning at14. Admin selection requires current authority
and retained founder provenance. All retain the eight-hour absolute lifetime.
Original export requires verified sign-in within fifteen minutes. Passkey
enrollment requires verified sign-in within five minutes. The browser's shared
Admin reauthentication modal requires a strong
same-account sign-in with a new native session/sign-in group and fresh workspace
admission before restoring protected content. Timing or modal completion grants
no additional resource authority.

## Source and transport

- `entry` binds session policy, active membership and capabilities on one
  connection. It omits admission when the current policy blocks access.
- `summary` returns bounded conversation and Admin directory counts for the
  current viewer and native session. It checks case visibility after ordered
  row locks and checks session policy again before returning the counts.
- `listMembers` checks Admin admission and returns the paginated directory with
  its native viewer binding. The client rejects responses from a different session.
- `contracts.ts`: safe membership/invitation/removal DTOs. `InvitationIssue.delivery`
  is private server delivery material and must never become HTTP JSON or logs.
- `access.ts`: native binding, sorted user locks, current admission and one shared
  advisory lock for membership writes.
- `services.ts`: invitation lifecycle, lists, exact workspace counts, direct Staff
  revocation and target-consented Admin removal.
- `http-handler.ts`: bounded exact-origin POST `{operation,input}`, `{data}` success
  and `{code}` failure. The outer route first uses configured
  `validateResourceRequest`; this facade grants no proxy trust.

The handler's optional `deliverInvitation(delivery, locale)` runs after commit.
It exposes only `deliveryState: not_sent|submitted|failed|replayed`. Submitted
means that the adapter accepted the request, not inbox delivery. Mail failure
retains the pending invitation. An exact create/resend replay has no raw token
and never sends again; the Admin may explicitly resend with a new request ID and
current revision. The root-owned mail adapter and application routes compose this
module separately.

### Invitation email on local and ngrok

The Web process sends new invitations and resends directly through ZeptoMail.
For a local Next instance, including one reached through ngrok, set
`ZEPTOMAIL_API_URL`, `ZEPTOMAIL_FROM_ADDRESS` and `ZEPTOMAIL_SEND_TOKEN` in
the private Web runtime. Use the approved Agent endpoint and From address and
enter its raw send token privately. Set `ZEPTOMAIL_REPLY_TO_ADDRESS` if the
approved invitation reply policy uses it. Restart the local Web process after
updating its environment. A missing required setting fails before the provider
request, even if the invitation row was saved. The mail worker has no invitation
job to inspect.

For a saved invitation with an unconfirmed email, check the ZeptoMail Agent
event for the attempted send time before resending. Use **Resend** on the
existing pending row. It replaces the previous link and expiry. If no row was
saved, resolve the application error before creating the invitation again.

## Invitations and removal

Invitations always grant Staff, optionally ordinary case-conversation handling
(`canHandleCaseConversations`, default false). They grant no support management,
preparation, source-document, original-export or signing authority. Only the token
hash is retained. Expiry is **48 hours** on the database clock. Resend rotates the
token and deadline on the same pending invitation, invalidating the earlier token;
this is the implementation's single-use security behavior. Cancellation and
expired/accepted tokens cannot activate membership.

Opening the current invite takes existing recipients to sign-in and new
recipients to account creation. A current invitation pre-fills the recipient’s
email address. The server checks for an account at that address each time the
link opens. Verification, sign-in and security setup stay inside that invitation. The recipient still selects **Accept
invitation** before entering Staff Workspace.

`invitationStatus` checks the native session and the invitation on a single
connection. The read returns a state and the current viewer binding. An absent
or replaced token and a different recipient produce the same response. The
recipient can see eligibility only after the final session and expiry checks.
The browser sends its expected viewer and session with explicit acceptance.
Exact retries use the original request ID, and an accepted receipt is available
while that recipient still has active Staff membership.

Acceptance requires the exact currently verified recipient account, complete
current native security setup, a live inviting Admin and current resource proof.
It activates the explicitly invited access without another Admin approval. It
creates/updates the legacy staff timing/ordinary support row with no management
grant; any old eligibility revision advances so retained case grants do not revive.
The server’s test signup allowlist also applies to invited recipients.

Staff revocation atomically revokes membership and suspends `staff_access`,
advancing its revision while preserving stored capability flags and audit history.
Current case APIs consequently reject old support grants. Native Auth sessions may
remain valid for separately authorized client access. General-support eligibility
is owned separately; its owner must integrate current workspace revocation before
that module is exposed through the shell. This module changes no general-support
table or grants.

An Admin cannot request their own removal. The target alone accepts/rejects the
request. Consent applies removal in the same serialized transaction; requester
and target must still have current Admin access, target revision must match, and
at least one active Admin remains. Successful self-consent returns its receipt;
later workspace calls (including revoked retries) are denied. No last-Admin bypass
or automatic recovery administrator is installed.

## Schema, operator bootstrap and permissions

The [registered migration](../../../migrations/0009_staff_workspace.sql) adds
membership, invitation, removal, and event tables. The [migrations guide](../../../migrations/README.md)
owns release order. The earlier owner-led apply is recorded in the local
[migration receipt](../../../../../docs/output/staff-workspace-activation-2026-11-09/owner-migration.json).

`scripts/provision-workspace-admins.mjs` is the separate controlled operator
helper. It creates neither accounts nor retained support-founder evidence. Its
unchanged v1 contract requires exactly the existing two stable founder Auth IDs;
explicit v2 `single-initial` requires only its named initial founder. Both require exact retained
bootstrap evidence, current active support handling/management and current native
verified security setup. It never changes those facts. Normal web requests never
call it, and email labels, signup and startup never assign a role.

The helper reuses the existing founder command's strict private manifest reader.
Version1 remains exactly `version,requestId,founderUserIds,target` with two targets.
Version2 is exactly `version,stage,requestId,founderUserId,target`, with `version:2`,
`stage:'single-initial'` and one singular target. It does not accept a one-item v1
array or an addition stage. See the [founder guide](../../../scripts/apply-neon-development.md#founder-provisioning) for both shapes;
the target contains `host,port,transport,database,role,schemaFingerprint,history`.
`history` is an ordered list of `{hash,createdAt}`. Use an owned regular file with
mode 0600, outside source control; no password belongs in it. Do not reuse the old
founder schema fingerprint. This helper's exported read-only
`inspectWorkspaceProvisioningTarget(client)` pins the current nine relevant
Auth/eligibility/audit/workspace/history tables, their owners, columns, constraints,
indexes, triggers and functions, plus exact migration history. Target review and
manifest creation require a separately selected existing database connection;
the script chooses no environment or database by default.

From `apps/web`, with the selected pinned Node executable:

```sh
../../node_modules/.bin/node scripts/provision-workspace-admins.mjs --manifest /private/reviewed-workspace-manifest.json
```

Preview is database-enforced read-only, takes no row/advisory locks and writes
nothing. Only adding explicit `--apply` enables the controlled write path. Apply
repeats target/schema/history/privilege checks, takes the same
`jambo-finance.staff-workspace-membership.v1` writer lock, sorted Auth user
`NO KEY UPDATE` locks, then eligibility and membership locks. It atomically adds
the two v1 Admin memberships/events, or just the one v2 initial membership/event,
naming the actual database
operator role, request ID and manifest hash, without impersonating an Auth
session. An exact completed request is a no-op. Partial, revoked, revised,
different-pair or ambiguous history is refused; this command cannot repair or
reactivate access. Retain the reviewed private manifest and approved receipt.

The owner-selected founder1-only development stage uses v2 in both controlled
tools. First establish only that account's retained support-founder evidence, then
its Workspace membership after native email/authenticator/recovery setup is ready.
The v2 founder audit correlation is a deterministic UUIDv8 distinct from v1's
UUIDv4; its receipt keeps the original request ID and returns `auditRequestId`.
The Workspace event separately retains the full reviewed-manifest hash. Neither
is cryptographic approval. These contracts cannot reinterpret a truncated v1 pair
as a completed v2 grant. They grant no authority to an unselected founder2 and
change no native credentials, sessions or client case grants. The existing account
keeps its independently authorized client view, subject to current server policy.
A later second founder/Admin requires a separately reviewed staged-addition path
and explicit evidence; no such addition, automatic repair, appointment API or
last-Admin bypass is provided here.

Use a dedicated restricted non-owner operator, never the web or migration role.
It needs SELECT on the fields inspected by the helper; `two_factor` needs only
`user_id,verified`, never secret/backup-code columns. Row locks require UPDATE
only on `updated_at` in `user,staff_access,staff_workspace_membership`. Its only
INSERT rights are membership `user_id,role,state,revision` and event
`actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision`.
It must have no other INSERT/UPDATE on those nine tables, DELETE/TRUNCATE/TRIGGER,
schema CREATE/ownership or elevated role attributes. A preview role needs only
the SELECT subset. Credentials come only from `WORKSPACE_PROVISION_PASSWORD`
(optional for the explicit owned Unix socket); no app env, DATABASE_URL,
PGPASSWORD or pgpass-file fallback is read. TLS requires verified peer identity.

Review the current effective rights before apply. The optional
`staffWorkspace:true` runtime profile includes the narrow Workspace grants.
[Runtime profile](../../../scripts/neon-runtime-profile.md) ·
[Operator grant renderer](../../../scripts/staff-workspace-permissions.mjs).

The local [development activation receipt](../../../../../docs/output/client-account-c1-2026-11-09/development-activation.json)
records the single initial founder/Admin and preserved Client access. The
[migration and grant receipts](../../../../../docs/output/staff-workspace-activation-2026-11-09/README.md)
record that stage and its limits. Recheck target, schema, history, and rights
before any separately authorized operation.

Before real invitation rollout, the ingress owner must verify the installed
logging configuration and actual logs. The committed Nginx source uses structured
`ingress` logging with fixed route categories and omits raw URLs, query strings
and referrers. Invitation and native verification callback URLs carry bearer
tokens; page `no-referrer` headers protect outgoing browser referrers, not incoming
logging elsewhere. Application tables retain only the hash and these services
never log the raw token. No real invitation was sent by this batch; deployed
configuration and live log acceptance remain with runtime delivery.

Workspace-specific runtime privilege boundary:

- Membership: SELECT; INSERT only `user_id,state,revision`; UPDATE only
  `state,revision,updated_at`. `role` defaults to Staff and cannot be inserted or
  updated by the normal web role; Admin provisioning uses the separate operator.
- Invitations/removal requests: SELECT/INSERT and only their actual lifecycle
  UPDATE columns; immutable recipient/creator/target fields need no UPDATE right.
- Workspace events: SELECT; INSERT only
  `actor_user_id,actor_session_id,target_user_id,request_id,action,payload_hash,resource_id,revision,reason`.
  `actor_kind` defaults to `user`; the web role cannot write operator provenance.
  No UPDATE/DELETE/TRUNCATE/schema ownership.
- Legacy `staff_access`: SELECT; ordinary INSERT only
  `user_id,status,can_handle_support,revision`; UPDATE only
  `status,can_handle_support,revision,updated_at`. No management-flag write.
- Existing typed audit INSERT needs current actor/session and eligibility fields.
  Preserve current Auth/user lock privileges; grant no credential/factor writes.

These columns describe the reviewed workspace capability in the runtime profile.
The earlier owner-led thirteen-statement delta is recorded as applied in the
development activation history above; this documentation applies no grants.
Routes/mail adapters reuse their separately scoped services and permissions.
Review current effective rights and the selected target before a later release;
additive column grants do not remove broader existing or inherited access.

## Admin-initiated Staff password resets

`password-reset.ts` accepts the expected viewer/session, target user, membership
revision, displayed email and request ID. It resolves native identity before
opening the Auth-bound transaction. The existing membership writer lock and
sorted user locks serialize it with revocation; current Admin admission and
native resource assurance are checked after waits and before completion. Only
active, email-verified Staff targets are in this batch. It does not add another
five-minute sign-in requirement or Admin/self reset target.

Before a new issuance, the service checks that its database login can update the
native account's `password` and `updated_at` columns. The current restricted
profile lacks those rights; this affects ordinary native reset completion too.
`scripts/password-reset-permissions.mjs` prepares only the two-column grant for
isolated tests and review. The optional shared-profile candidate preserves every
existing mode; integration and real activation remain separately reviewed. The
Admin control issues no new link when the known completion rights are missing.

The service records `staff.password_reset_requested` and invokes the maintained
native request route on the same connection. The Auth bridge retains the native
HTTP rate limiter, privately captures the existing sender callback, and waits
for native cleanup before the final authorization check. Only a confirmed commit
releases that mail to the existing Auth sender. A commit failure or unknown commit
result releases no mail. Database errors and native mail material never enter
the public receipt.

The audit request key prevents another token/mail on an exact retry. The native
IP/path limit remains three requests per minute; the service also limits newly
recorded requests to three per minute for the actor and recipient, serialized by
the existing membership lock. These are implementation abuse controls. Replays
consume no extra allowance. The receipt distinguishes submitted, unconfirmed mail
failure and an existing request; it proves neither inbox delivery nor completion.
This uses the existing sender, with no durable-mail claim. An interrupted process
after commit can leave an unsent request; an explicit new request remains possible
under the same limits.

Native Auth still generates and consumes the reset token, hashes the recipient's
chosen password and revokes their sessions on completion. Merely requesting the
link changes no password, session, factor, recovery code, passkey or workspace
grant. No Admin ever receives the link/token or sets the password through this
control. Existing self-service reset behavior remains separate and unchanged.

The new event action needs the additive constraint draft in
`migrations/drafts/staff-password-reset.sql`. Historical0009, active migration
history and normal runtime permissions are preserved. The service writes its
audit before native issuance, so the old constraint rejects it without issuing
a link. Source implementation does not apply or register that draft, grant rights
on a retained target, send live mail, or establish actual-device acceptance.

## Request to protected case operation

Resolve the native cookie through `resolveCurrentSession` before opening the
case transaction. Take sorted user SHARE locks before the exact native session
lock. `policy-selection.ts` classifies retained staff rows for staff timing.
Auth's `recheckSessionAccess` then checks native setup, factor provenance,
sign-in policy, expiry and recovery restrictions on the transaction. The Case
service separately locks and checks current staff eligibility, participation and
grants after waits and before returning data or committing a protected write.
Replies commit the message and audit together. A new transport must explicitly
supply the Case operation policy.

Classification acquires no staff row lock before Case's sorted staff-lock
phase. Eligibility writers, including founder provisioning, take the
conflicting user NO KEY UPDATE lock before changing staff state. This also
serializes absent-row promotion with classification. Preserve that order when
adding eligibility writers.

## Session-control transport

The explicit Node Route Handlers under `/api/session-policy/` are request-time
only. Shared `staff-session/route-handler.ts` rejects unsupported methods,
including HEAD and OPTIONS, and uses `validateResourceRequest` before loading
the current eligibility and policy modules. The transport enforces the configured
host, same-origin Fetch Metadata for GETs without Origin, and exact Origin on POSTs.
It preserves cookies, body, headers, and cancellation. Auth/onboarding endpoint
allowlists remain separate.

| Endpoint | Accepted JSON | Effect |
| --- | --- | --- |
| `GET /api/session-policy/status` | None | Read safe status without renewing activity. |
| `POST /api/session-policy/activity` | `{signInId, revision}` | Extend a still-valid sign-in group after current activity. |
| `POST /api/session-policy/lock` | `{signInId}` | Lock the current group. |

POSTs reject unknown fields and enforce a 1 KiB body limit and 5-second read
limit. The adapter returns fixed denial codes and private, no-store responses.
Module initialization failure returns `SESSION_POLICY_UNAVAILABLE`. Identity,
factor evidence and deadlines come from the server.

`assertCurrentSupportStaff` takes the user lock, rechecks the native session,
locks active support eligibility, and rechecks native state again. Workspace
session control uses its current workspace membership callback. Native Auth
independently rechecks its policy within the activity or lock transaction.
Only full sign-in creates a fresh sign-in group for reentry. The old group
stays locked and each resource still checks its own authority.

## Verification

From the repository root, `pnpm test staff workspace-db` uses the existing
owned socket-only PostgreSQL fixture and maintained native
signed cookies, with explicit synthetic factor-policy facts. It reads no app env,
contacts no existing target and forbids network/mail. Cases cover invitation
hash/expiry/single-use/replay and recipient/setup checks, safe HTTP/delivery,
restricted runtime rights, atomic eligibility suspension/audit rollback, mutually
requested Admin removals and an independently observed user-lock/expiry race.
The `Services` section also checks entry binding, safe locked entry, scoped
summary counts, and grant revocation during a case lock wait.
The operator checks cover read-only preview, exact retained-pair provisioning and
retry, native setup/evidence requirements, changed-state refusal, target/schema/
history/privilege drift, transactional rollback, concurrent retry and current
eligibility after an independently observed Auth user-lock wait.
Use `pnpm test staff workspace-provisioning` for the operator cases and
`pnpm test staff workspace-grants` for the grant comparison. Use
`pnpm test staff session-policy-routes` and `pnpm test staff session-request`
for mounted route wiring, bounded cancellation, and origin checks. The
`Resource admission` section in `authentication-client.test.mjs` covers the
configured transports, including origin pinning and rejection before private
runtime settings. Use `pnpm test cases conversation-facade` for observed
lock-versus-reply orderings and expiry during a Case lock wait.
From the repository root, `pnpm --filter @jambo-finance/web typecheck` checks
this backend with the rest of the web app and regenerates Next route types.

These checks do not establish real MFA ceremonies/devices, accepted deployment,
real operator bootstrap, live mail or existing-database migration/privilege readiness.

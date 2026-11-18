# Staff Workspace

Workstream: Staff Workspace & Navigation (Codex chat `01a1bde1-3f84-7a13-92a1-a70f42dced20`).

The selected Summary strip uses `/[locale]/staff`, desktop top navigation, a
full-height docked tablet sidebar and a full-height mobile navigation drawer.
Admin and Staff share one frame. Current navigation exposes implemented routes;
new modules join this layout rather than create another dashboard or Auth flow.

## Workspace photography and glass

Desktop navigation follows the logo in the same row. The five-photo backdrop
persists across Staff routes and advances every nine seconds while visible and
admitted. Use Previous and Next to choose a photo and pause rotation, or Play
to resume. Reduced motion keeps manual controls. Reduced transparency and
forced colors use solid surfaces.

The photo has a light plum tint. Foreground panels use their existing theme
colors and 12 px backdrop blur. Overview shares a 93% opaque panel across its
heading, counts, Next actions and My account. Desktop columns have vertical
dividers and stacked sections have horizontal dividers.

The morning, team and evening scenes are from the reviewed design. The review
and planning scenes are original ImageGen images featuring men and women.
Their original files are `exec-c418fd0a-5a79-4b23-92a3-dc342ec63833.png` and
`exec-d4f37a23-00df-4b4f-a869-d9b2e7961ed4.png`. Five pairs of lossy 480 and
960 px WebPs are in `public/images/staff-workspace/`. The first photo is
24,534 bytes on narrow screens and 66,236 bytes on wider screens. Later photos
load as requested.

## Inactivity and Overview loading

A current server check decides whether inactivity ended the session. Ordinary
Staff return through localized sign-in with the validated workspace page as
their destination. Admins use the existing concealed sign-in dialog. A response
sampled just before expiry keeps content covered and schedules one follow-up.
A denied Staff activity request also checks the current session before deciding
whether to ask for sign-in or show access denial.

Overview uses one placeholder while admission is pending. Its first admitted
render includes the guarded summary. Support updates and queue previews finish
inside that view with accessible loading status. Their results follow the current
viewer, native session and admission epoch. An expired Support read checks the
session, while access denial conceals the workspace.

Run the existing named suites from the repository root with both queue notice
flags off. `pnpm test staff workspace`, `pnpm test staff session-controller`,
`pnpm test staff workspace-db` and `pnpm test staff workspace-http` cover the
Staff changes. `pnpm test authentication-client session-redirects` and
`pnpm test authentication-client continuation` cover the shared sign-in paths.
Use the execution board's Staff inactivity entry for the matching browser
receipt, measured profile and current commit status.

## How the source connects

- The staff route layout supplies the configured origin, locale, owned catalogs,
  provider and frame; nested pages supply content.
- `controller.ts` owns current admission and both released case controllers.
  Session concealment aborts pending reads and clears visible identity/module
  data synchronously. Restore reads current server session policy, then workspace
  membership/capabilities, then module data. A response from another native
  account conceals the shell. Browser state grants no authority.
- `frame.tsx` reuses branding, Outfit, locale/theme controls and native session
  UI. Confirmed Admin expiry opens the shared native sign-in modal while private
  content stays unmounted. Resume requires the same account, a new native session
  and sign-in group, and fresh admission matching the current session policy.
  A changed account exits the retained work context. Ordinary Staff/client expiry
  uses the shared sign-in redirect; manual lock and network uncertainty remain
  distinct.
- `overview.tsx` uses actual member/invitation aggregates. “Conversations shown”
  is the bounded current list count, not a firm-wide or lifetime total.
- `administration.tsx`, `data.ts` and `mutation-dialog.tsx` compose the directory,
  invitations and target-consented removal. Mutations use current revisions;
  uncertain results retain the exact body/request ID for retry. Refresh closes
  the action and reloads records. Concealment unmounts private pages.
- Staff administration uses the shared toast for confirmed invitation and
  access outcomes. Invitation notices distinguish a saved record, submitted
  email and replay. Delivery problems keep recovery guidance on the page.
  Toasts omit recipient details and clear on page exit or concealment.
- `account.tsx` reads the safe own-account profile and matches its viewer and
  sign-in policy before displaying read-only name/email and native security
  status. It reuses the shared profile/security sections, password-reset action
  and `/account` link; it does not edit names, email or workspace permissions.
- `conversations.tsx` mounts the released case list/thread/team/picker. Case
  participation never assigns preparation, tax documents or general helpdesk.
- `invitation.tsx` uses native registration, verification, MFA, passkeys and
  recovery. Its server page validates one token and keys the host by origin,
  locale, token and native verification error. Verification returns to a fixed
  same-origin invitation URL. Explicit Finish accepts the recipient-bound invite;
  locked/recovery-restricted sessions get a fresh-sign-in action. Setup completion
  alone grants no access. Success replaces the URL with `/staff`. Tokens are not
  written to browser storage; application storage retains only their hash.
- `http-client.ts` uses bounded same-origin, no-store JSON with a15-second
  deadline. API entries validate configured transport before private imports.
  Backend membership/action checks authorize every operation; link visibility
  never replaces those checks.

### Case conversation updates

`listCaseStaffNotices` delegates to the Case-owned read on the locked Workspace
transaction. It defaults to 10 notices, caps pages at 25 and accepts only an
optional UUID `afterId` and a limit. The Case service checks the current
recipient, membership revision, Staff eligibility and conversation grant. Staff
checks the native session before and after the read. Responses expose notice
ID, case ID, kind and time, without a message body or taxpayer details.

The browser validates the exact response and its viewer/session, then checks
the current admission epoch before showing results. Concealment aborts reads
and removes the section. A Case 403 refreshes Workspace admission, so losing
Case access can leave authorized General Support available. A 401 rechecks the
session. These sections use an accessible loading status within Overview and
add no second visible skeleton.

`CASE_STAFF_NOTICES_ENABLED` stays off in the development app until its
separate schema, permissions and activation checks are approved. The off path
returns an authorized empty page before touching the new table. Delivery uses
its own flag and Case-owned worker checks; UI integration does not enable mail.
Run `pnpm test staff workspace`, `pnpm test staff workspace-http` and
`pnpm test staff workspace-db` for parser, current-session, capability,
pagination and facade checks. These checks use fake responses or disposable
local PostgreSQL. They do not measure development Neon or prove mail delivery.

November 18 scoped-checkpoint verification passed 62 Workspace, 24 mounted
HTTP and 49 disposable-database checks. The database run used real PostgreSQL
18.6 in a network-disabled local Docker container after the native fixture hit
macOS's shared-memory limit. The existing adapter preserved UNIX-socket identity
and transaction checks. Six rendered phone/desktop profiles passed 20 Case
Refresh attempts each with fake 60 ms API responses and 66.0–81.9 ms p95.
Both themes, EN/SW links and additional 320/768 px captures passed. Each profile
also concealed content on one genuine hidden-tab return and restored it after
fresh admission; one attempt does not establish a return p95. Native API/Neon
timing remains unverified. The
[scoped browser receipt](../../../../../docs/output/.tmp/staff-case-notices.ki8hsdqv/commit-checks/browser-result.json)
and [named-suite checks](../../../../../docs/output/.tmp/staff-case-notices.ki8hsdqv/commit-checks/staff-candidate-checks.json)
record conditions, counts and limits.

Current founders/Workspace Admins warn after29 minutes and lock after30; ordinary
Staff warns after4 and locks after5, and clients warn after14 and lock after15.
The eight-hour absolute lifetime and separate five-minute sensitive-action
freshness checks remain independent of those idle windows. Timing selects no
workspace, case, document, reviewer or signing authority.

## Routes and module integration

```
/[locale]/staff
  /account
  /work/conversations
  /work/conversations/[caseId]
  /administration/members
  /administration/invitations
  /administration/removal-requests
/[locale]/staff-invitation?token=…
/api/staff-workspace
/api/staff-workspace/session/{status,activity,lock}
```

Register permitted links in the shared navigation and add content routes beneath
`(staff)/staff`. Use the current admission generation to cancel/discard stale
reads. Each module must check its own current server capability, record scope and
assignment, and integrate workspace revocation with its eligibility before it is
mounted. Reuse native session/identity guards; support flags are not Admin roles.

[Workspace authority and operator setup](#workspace-authority) describes
the registered migration, invitations and removal, runtime rights, and controlled
Admin bootstrap.

General technical/account tickets, preparation/reviewer assignment, filing-status
updates and client tracking, own completed-return history/contracts, name/email
editing, communications and dedicated Admin reset controls remain separately
owned work. My account already displays the read-only profile/security settings,
links to the native password-reset form and opens `/account` under that account's
independent access checks. Future modules have no placeholder functional route
or invented count here.

### Phone case conversation

At the existing 44 rem phone breakpoint, the Staff case thread is 96% of the
viewport, capped at 30 rem. Back, Case details, Team and Assign share one row.
Assign opens the existing Support team dialog with its assignment picker
already open. The labeled actions retain their permission checks and the
dialogs restore focus to their triggers. Tablet and desktop keep their full
action labels and the existing navigation.

The reply field starts at one line and uses native `field-sizing` where
supported. Long drafts scroll inside the field after it reaches its height
limit. Send sits beside the field, and retry and validation keep their existing
controls. Run `pnpm test staff case-detail` and use
`pnpm test cases conversation-preview` for the synthetic browser fixture.
Chrome verified English and Swahili at 320–704 px, tablet and desktop controls,
and the existing dialogs and reply flow in the synthetic fixture. Software
keyboard height was simulated. [Browser receipt](../../../../../docs/output/.tmp/staff-phone-browser.DXOmBQ/receipt.json).

## Workspace authority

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

### Source and transport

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

### Invitations and removal

Invitations always grant Staff, optionally ordinary case-conversation handling
(`canHandleCaseConversations`, default false). They grant no support management,
preparation, source-document, original-export or signing authority. Only the token
hash is retained. Expiry is **48 hours** on the database clock. Resend rotates the
token and deadline on the same pending invitation, invalidating the earlier token;
this is the implementation's single-use security behavior. Cancellation and
expired/accepted tokens cannot activate membership.

Acceptance requires the exact currently verified recipient account, complete
current native security setup, a live inviting Admin and current resource proof.
It activates the explicitly invited access without another Admin approval. It
creates/updates the legacy staff timing/ordinary support row with no management
grant; any old eligibility revision advances so retained case grants do not revive.
The temporary four-address signup policy remains unchanged. Invitation acceptance
does not let other addresses register or create a separate credential system.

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

### Schema, operator bootstrap and permissions

`migrations/0009_staff_workspace.sql` is the registered additive migration with
its matching Drizzle snapshot/journal and schema configuration. It creates only
membership, invitation, removal and event tables. The original draft remains as
dated evidence;0000–0008 and their snapshots are unchanged. The owner-led November 9 migration and subsequent development activation
are recorded in the dated evidence below. Verify current history before running
a migration on an existing target.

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
array or an addition stage. See `scripts/provision-founders.md` for both shapes;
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

`scripts/neon-runtime-profile.mjs` now has the explicit `staffWorkspace:true`
profile. It emits nineteen-table rights including narrow workspace INSERTs and
ordinary legacy eligibility writes; omission/false preserves the original
fifteen-table profile byte for byte. `scripts/staff-workspace-permissions.mjs`
separately renders the restricted workspace operator or SELECT-only preview
rights, without connecting, creating roles or applying SQL. The founder operator
remains separate. Review actual effective privileges: additive narrow grants do
not remove broader existing or inherited access.

The concrete source/check/readiness/activation plan is in
`docs/output/staff-workspace-activation-2026-11-09/README.md` from the repository
root. It selects founder1 only, keeps the same Auth identity/client grants and
does not select a production target, deployment or second-founder activation.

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
The earlier owner-led thirteen-statement delta is recorded in the dated
development evidence below; this documentation applies no grants.
Routes/mail adapters reuse their separately scoped services and permissions.
Review current effective rights and the selected target before a later release;
additive column grants do not remove broader existing or inherited access.

## Verification

From the repository root, use the existing test menu or run a named section:

```sh
pnpm test --menu
pnpm test staff workspace
pnpm test staff workspace-http
pnpm test staff session-request
pnpm test staff session-http
pnpm test staff case-list
pnpm test staff case-detail
```

These sections run with the workspace's pinned Node and installed dependencies.
The mounted-route section covers local, ngrok, and deployed ingress,
invitation delivery handoff, and transport admission with synthetic services.
The session request and HTTP sections check the Staff API facade and shared
browser transport with synthetic requests and responses. None of these sections
connects to a database or sends mail.

From the repository root, `pnpm test staff workspace-db`
uses the existing owned socket-only PostgreSQL fixture and maintained native
signed cookies, with explicit synthetic factor-policy facts. It reads no app env,
contacts no existing target and forbids network/mail. Cases cover invitation
hash/expiry/single-use/replay and recipient/setup checks, safe HTTP/delivery,
restricted runtime rights, atomic eligibility suspension/audit rollback, mutually
requested Admin removals and an independently observed user-lock/expiry race.
The operator checks cover read-only preview, exact retained-pair provisioning and
retry, native setup/evidence requirements, changed-state refusal, target/schema/
history/privilege drift, transactional rollback, concurrent retry and current
eligibility after an independently observed Auth user-lock wait.
Select `Provisioning` for the operator section or `Runtime profile definitions`
for the offline grant comparison.
From the repository root, `pnpm --filter @jambo-finance/web typecheck` checks
this backend with the rest of the web app and regenerates Next route types.

These checks do not establish real MFA ceremonies/devices, accepted deployment,
real operator bootstrap, live mail or existing-database migration/privilege readiness.

### Preparation pickup pilot

The Case-owned disposable PostgreSQL fixture enables `/en/staff/work/preparation`
and its Swahili equivalent. The page, navigation and API share the same local
fixture guard. The normal Staff build keeps the pilot closed. The current
preparation grant or approval assignment determines what appears in each queue.
My work moves ahead of Available cases when a hold or assignment occupies the
preparer's slot. A successful pickup matches its receipt to the refreshed row
before announcing the outcome and moving displaced keyboard focus. Admin review
merges approval and backup coverage by request ID. The server still determines
which decisions and backup actions are available to the signed-in Admin.
Actions carry the exact signed-in viewer and session from the current queue.
An unconfirmed action retains its request ID within the same sign-in. A lock,
hidden tab or new sign-in conceals the page. Reload follows fresh Staff admission
and verifies the queue response against the current native session.

Assigned cases shows the responsible preparer and current contributors by name.
An eligible Admin can join or take over a case before QA. Joining leaves the
current preparer responsible. Take over and Reassign use the shared Staff dialog
to confirm who will be responsible. Reassign is available to the designated
Operations Admin, and its picker loads eligible seniors with capacity when it
opens. The existing approval flow still applies to junior pickup. An unconfirmed
transfer retains the same request ID, assignment and recipient on retry.

`pnpm test staff workspace` covers the route gate, exact sign-in return,
concealment, session replacement, access denial, the scoped candidate list,
and exact reassignment retries.
Use the [Case suite](../tax-filing-cases/README.md#preparation-pickup-rehearsal)
for assignment, hold expiry, approval and backup coverage with synthetic cases.
See the [execution board](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-pickup-pilot)
for browser timings and operational readiness.

## Dated evidence and recovery

These records describe the exact versions and environments tested. Consult the
local execution board for current acceptance and activation prerequisites.

- **November 9 development activation.** The retained 0008 preflight, owner-led
  0009 apply, exact runtime-grant delta and controlled founder1-only provisioning
  are in `docs/output/staff-workspace-activation-2026-11-09/`. The coordinated
  0010 receipt at
  `docs/output/client-account-c1-2026-11-09/development-activation.json`
  records one active Admin and preservation of that account's credentials
  and separate client access.
- **November 10 app switching.** The source and synthetic phone/tablet checks
  are in `docs/output/staff-reauthentication-background-2026-11-10.json`.
- **November 11 invitations, startup and performance.** The synthetic acceptance,
  timings and known gaps are in the November 11 Staff receipts indexed on the
  execution board. Admin-initiated password-reset source and rehearsal evidence
  are in `docs/output/staff-workspace-implementation-2026-11-08/`.
- **November 12 navigation.** Original and alpha verification and recovery
  bundles remain in `docs/output/staff-workspace-navigation-checkpoint-2026-11-12/`.

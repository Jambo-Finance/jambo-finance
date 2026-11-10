# Tax filing case services

This server-only code consumes the existing Auth session contract and six tax
filing case tables. Two ordinary POST Route Handlers now mount staff conversation
and list transports; shared Staff Workspace page composition is separately owned.
Source wiring is not deployed acceptance.
The saved development-Neon checkpoint records migrations0000–0008 and restricted
roles applied, followed by native/browser synthetic Auth/case acceptance; all
synthetic records were cleaned. Persistent owner demo grants and the real client/
staff route integration are separate pending work. The November8 D-065 direction
allows the same development-backed in-scope/experimental functions through local,
ngrok and the main deployed website after a successful release. Local/ngrok remain
supported; no production-data default or automatic cutover is selected. Earlier closed-route
receipts remain historical evidence; this README does not claim deployed rollout.
The local canonical environment/owner contract is in
`docs/architecture/ARCHITECTURE.md#deployed-development-environment-contract`.
The record is
a tax filing case, its screen is a tax filing workspace, and preparation
follows a tax filing workflow. A tax return is the prepared artifact. General technical support
is separate. Historical migrations0000–0005 retain their identities and bytes.
0005 is the prior filing_request rename;0006 renames those retained tables/columns/
constraints/indexes and the creation audit label to tax_filing_case in place,
preserving record IDs, messages, revisions and grant history.

## How the files connect

`transactions.ts` owns the common transaction boundary. `creation.ts` owns draft
initialization. `support-assignments.ts` owns staff assignment and revocation.
`conversations.ts` owns staff/client replies and bounded reads. `case-lists.ts` owns
bounded client, assigned-staff and manager tax filing case lists. Each
imports `server-only`, preventing accidental use in client bundles. Existing
Auth and database modules are consumed without modification.
`support-team.ts` owns the named support roster, the founder-only staff directory and the
shared effective-support-grant lookup used by replies and workspace reads.

`withTaxFilingCase` first calls Auth's `resolveCurrentSession` before opening a transaction.
Auth keeps the session token privately; tax filing case code receives an opaque user/session
binding. Input cannot choose the author, audit actor or founder role.

Inside READ COMMITTED, involved Auth users are locked in sorted ID order, then
`recheckCurrentSession` locks/checks the actor session, then staff records are
locked in the same sorted order, then the tax filing case. Writes take a tax filing case UPDATE lock;
reads take SHARE. Staff eligibility updates conflict with the staff SHARE lock;
tax filing case revocation conflicts with the tax filing case lock; session deletion conflicts with
the session SHARE lock. A five-second lock timeout bounds contention.

Waiting does not stop time. Session expiry is checked after domain locks, before
fresh writes and again before transaction completion. Late expiry rolls back
earlier writes. This establishes validity at that check, not at eventual network
delivery. The ordinary Auth session API never runs inside held tax filing case/session locks,
where its expired-session cleanup could wait against our own transaction.

## Creating an own draft

`createTaxFilingCase(headers, { taxYear, serviceCode, creationRequestId })` requires a
current verified-email session. Only `individual_return` is supported; years
1900–9999 are structurally valid, not a claim of tax-year eligibility. Actor,
creator, initial membership, DRAFT state and permissions are server-owned.
Callers cannot create on behalf of another account or choose workflow/staff powers.

Creation reuses `lockActor` for sorted account→session locking, timeouts and
same-transaction expiry checks. It inserts with the existing unique
`(created_by_user_id, creation_request_id)` key and `ON CONFLICT DO NOTHING`.
A separate READ COMMITTED statement reads/locks the tax filing case after any conflicting
insert commits. No new advisory lock, stronger account lock, table or migration
is needed.

For a new tax filing case, the transaction saves the creator's client membership plus
`tax_filing_case.created` and `client.granted` audits. Membership/audit failure or late expiry
rolls back all writes. A retry requires current unrevoked membership before
comparing payload or returning its tax filing case. Changed valid year conflicts; unsupported
service is invalid. Missing/revoked membership is never repaired. The receipt
contains current tax filing case metadata and membership revision, not a frozen initial
screen. Different keys can create tax filing cases for the same year; no product duplicate-
return rule is invented here.

This establishes conversation access only, not taxpayer/spouse representation,
identity approval, tax documents, preparation, signing or filing authority.

## Assignment and revocation

`assignSupport(headers, input)` accepts only `taxFilingCaseId`, `staffUserId`, `kind`
(`primary` or `escalation`), `expectedTaxFilingCaseRevision`, `reason` and `requestId`.
`revokeSupport` accepts `taxFilingCaseId`, `grantId`, `expectedTaxFilingCaseRevision`, `reason` and
`requestId`. UUIDs use v4, matching current generated IDs. Actor identity always
comes from Auth.

Management mutations require active support handling/management capabilities and
retained controlled-founder evidence. The transaction checks provenance before a
changed assignment snapshot can disclose a conflict, and again before mutation.
Company email or public signup never grants authority. Ordinary staff cannot assign themselves. A founder
can explicitly assign themselves before replying. Targets must be active handlers.

Assignment discovers existing grant owners before acquiring locks, then revalidates
the snapshot under the tax filing case lock. A changed snapshot returns a refresh/retry
conflict instead of acquiring earlier-order locks late. Manager permission is
checked before exposing that conflict. Replacement revokes primary/target slots
before inserting a new grant UUID. Historical revocations are never cleared.
Captured staff eligibility revisions prevent suspension/reactivation from
silently restoring old tax filing case grants.

Grant changes, tax filing case revision and typed audits commit together. A repeated request
UUID must match its saved target, kind, reason and expected revision, after current
manager authorization. Concurrent management requests can conflict if their
lock-target snapshot became stale; retry with the same UUID after refresh. Replies
advance a separate message counter, so they do not invalidate assignment revisions.

## Replies and reads

`replyAsStaff(headers, { taxFilingCaseId, grantId, clientRequestId, body })` requires the exact
unrevoked grant for the actor, matching their current staff eligibility revision.
Founders also use explicit self-assignment.

`replyAsClient(headers, { taxFilingCaseId, membershipRevision, clientRequestId, body })`
requires the actor's active membership at that exact revision, obtained from
creation or authorized history. Staff/manager permissions do not substitute. This
check precedes saved-message lookup, so an old tab/retry cannot silently adopt a
revoke/regrant's new generation.

Both modes call one `appendMessage` after their separate authorization. Membership
policy writers must lock the account then the same tax filing case before mutation and advance
membership revision. Race tests use test-only writers following that protocol;
this increment does not invent a founder/client-membership revoke API.

Permission is checked before a saved-message lookup: a revoked retry cannot return
its earlier message. Text is normalized to LF, trimmed, bounded to 32768 UTF-8
bytes, and rejects NUL/malformed Unicode. Identical canonical text and request UUID
return the same reply; changed text conflicts. Counter, message and audit share
one transaction. An audit failure rolls all three back. Message-number DTOs use
decimal strings, preserving bigint accuracy and JSON compatibility.

`readTaxFilingCaseConversation(headers, { taxFilingCaseId, after?, limit? })` authorizes a current
manager, staff grant or explicit unrevoked client membership before reading.
Suspended staff retain separately authorized own-client membership. Pages default
to25 messages, capped at50, ordered by tax filing case-local number. DTOs contain tax filing case
ID/year/workflow/revision, access kind and message fields; no tax documents,
document links, credentials or claimed checklist implementation. This layer adds
no terminal-state rule, tax-filing permission or signature authority.

The refreshed workspace also returns independent `permissions.manageSupport`,
`permissions.staffReply` (the current grant UUID or null) and
`permissions.clientReply` (the current membership revision or null). A founder's
management access does not imply reply access. After explicit self-assignment,
refresh returns the founder's actual reply grant. These are UI hints: every write
still checks current session, eligibility and exact grant/membership again.

## Named support roster and founder-only picker data

`readTaxFilingCaseSupportTeam(headers, { taxFilingCaseId, cursor?, limit? })` is
internal to current support managers and staff with an effective grant for that
case. Client membership alone does not allow it. Each member contains only
`userId`, `grantId`, `fullName`, `role` (`founder` or `supportStaff`) and `supportRole`
(`primary` or `additional`). UI labels should read **Primary support** and
**Additional support**. Names come from the assigned worker's Auth `user.name`,
never the assigning founder. A founder appears as a participant only with their
own effective grant. Assigning someone does not join the founder to the team.

The name is trimmed display data, not verified legal-name evidence. Empty names
return null; the UI must explicitly show a missing-name state and founders must
confirm useful staff names operationally. Never infer authority from a name or
email domain, fall back to exposing email, or require an invented two-word rule.
Render display names as escaped text. No preparation/reviewer/document roles are
inferred from support eligibility or bootstrap evidence.

Roster pages default to25, cap at50, and order primary first then stable user ID.
`nextCursor` is null or `{ supportRole, userId }`; use it to load the remainder,
not to silently hide additional contributors. Every page reauthorizes. Revoked
grants, suspended/nonhandling staff and mismatched eligibility generations are
omitted. Other members' names and eligibility are statement-time display facts,
not locked snapshots or authority for later operations.

Internal workspace reads include `supportTeam` (the first25 members and its
continuation cursor) and `permissions.pickSupportStaff`. Client-only workspace
reads keep their prior shape: neither field is returned, including for suspended
staff using independent client membership. Internal list rows now include only a
bounded primary-support display projection. Load the paginated roster after
selecting a conversation instead of issuing an unbounded team query per row.

`listAssignableSupportStaff(headers, { taxFilingCaseId, afterUserId?, limit? })`
is the staff picker's server data function. It requires current active support
handling/management capability **and** retained controlled-founder bootstrap
evidence. The evidence must have the provisioner's initial typed facts and null
actor/session/case/resource fields. Current revision need not remain1; suspension
or removed capability still denies. Company email, Lark membership and generic
management capability without that provenance do not open the directory. This
depends on controlled provisioning and trusted append-only audit custody; it is
not protection against a compromised database/operator.

Picker rows contain only `userId`, `fullName` and `role`. Active support handlers
are ordered/paged by stable user ID, default25/max50, with `nextAfterUserId` or
null. Candidate eligibility matches assignment's handler predicate. A row does
not prove a currently verified session, grant case access or authorize documents.
The selected person's eligibility is rechecked under locks by `assignSupport`.
Names/eligibility can change between pages; these are current pages, not a saved
directory snapshot.

Both functions reuse user → session → actor staff → case locks and the final
session check. Workspace projections reuse its existing transaction, without a
nested Auth call or new earlier-order locks. There are no new tables, packages,
jobs or additional running services for the roster itself.

**Founder mutation boundary:** assignment and explicit revocation now reuse the
same retained founder test as the picker inside their locked transactions.
The exact roster `grantId` identifies removal; a name or user ID cannot substitute.
The management callback runs after ordered user/session/staff locks and before
case/snapshot conflicts; current eligibility and the final session check remain.

## Tax filing case lists

`listTaxFilingCases(headers, { scope?, cursor?, limit? })` defaults to the client's
own active memberships. Explicit `staff` scope requires active eligibility and
an unrevoked grant at the same eligibility revision; `manager` scope requires
active management capability. Input never selects an account ID. Suspended staff
retain independent own-client access, not their staff queue.

Client pages contain only ID, tax year, workflow state, revision and creation time, with
25 rows by default and a maximum of50. `(createdAt,id)` keyset cursors retain
PostgreSQL's six fractional digits; JavaScript Date alone would lose microseconds.
After discovering at most51 authorized IDs, the service locks them in sorted ID
order, rechecks current access and session validity, then returns a page. A changed
permission while waiting returns `TAX_FILING_CASE_ACCESS_CHANGED` for refresh,
without leaking a partial page or cursor. Internal pages additionally return `primarySupport` or null, containing only
user ID, full display name, founder/staff label and primary-support role. One
bounded grant/staff/user join filters ineffective grants. Additional participants
remain in the selected case roster. No messages, documents or email addresses
are projected, and list reads do not update business records or audits.

## Evidence and remaining exposure work

See [test instructions](../../../tests/database/README.md). The fixture calls actual
services, Auth session helpers, installed native session handlers/options and the
current session-reference/transaction wrappers and logout-confirmation plugin with
synthetic users. Only infrastructure entry
imports are replaced in the test loader. Other server.ts hooks, the Next request
lifecycle, enabled rate limiting and browser behavior remain outside these tests.
Independent PostgreSQL connections and observed lock waits determine race order.

The real-chain suite additionally runs these services using restricted LOGIN
credentials after actual Auth/tax filing case migrations and synthetic founder provisioning.
It verifies allowed operations and denied capability/history/schema writes.

The actual resource entries are POST `/api/tax-filing-cases/workspace` and POST
`/api/tax-filing-cases/inbox`. `route-handler.ts` checks exact path/method/query,
uses Auth's `validateResourceRequest`, and lazy-loads the selected handler. Both
mounts supply `assertCurrentSupportStaff` and mandatory transaction callback
`recheckTaxFilingCaseSessionAccess`. The list accepts only explicit staff/manager
scope. `request.ts` bounds byte count/UTF-8/time; conversation bodies cap at
204800 bytes, list bodies at4096, with a five-second streamed-body deadline.
Unsupported entries close with404; admitted errors are sanitized/private/no-store.
Native Auth rate limits do not automatically cover these resource APIs.

Disposable tests execute the actual entries, validator and services under a
restricted role with native session cookies and fixture-written factor evidence.
Separate offline tests cover local/ngrok/deployed ingress profiles. These do not
establish live Next/Nginx/device/mail acceptance. Before deployment, finish shared
page composition, reviewed real staff provisioning and current operational checks. Staff-administration and client-membership
administration/regrant writers are not implemented here. Initial self-membership
is created only with a new draft. Attachments, document custody, signing and
workflow transitions remain separate. Whole-host memory remains unmeasured.

## Client conversation and durable reply notifications

POST `/api/tax-filing-cases/conversation` mounts the client-only read/reply
service. It derives native identity, then compares the screen's expected native
user/session as equality preconditions. Neither those values nor an Admin role
grant client membership. Current Account assurance and exact membership generation
are rechecked on the transaction connection after waits and before completion.
The minimized projection has actual author names, case status and own-recipient
email progress, without staff directories or assignment controls.

`conversations.ts` reuses the existing append, exact retry, message counter and
audit transaction. Its notification hook uses that same Drizzle transaction to
enqueue one copy per currently verified active client member except the author.
Recipient reads add no user locks after the case lock. The shared worker checks
current message correlation, membership generation, verified address and database
expiry before attempting the external send. Accepted/in-flight sends cannot be
recalled, and an ambiguous provider acknowledgement can cause duplicate email.

`notification-content.ts` reuses the existing localized email shell. The rendered
full reply is purpose-bound encrypted in delivery storage, not copied into job
JSON. `notification-preferences.ts` remembers only an admitted client's own locale
against their membership revision. `notification-state.ts` returns closed safe
states; service acceptance does not claim inbox delivery. Mail links use configured
`PUBLIC_APP_ORIGIN`, independent of the author's local/ngrok/main-site request
origin, and still require current application authorization.

The additive `migrations/drafts/case-mail-delivery.sql` and
`tax-filing-case-notifications.sql` are unregistered review drafts. The former
extends the historical General mail schema; it does not replace General SQL or
registered history. `scripts/case-notification-permissions.mjs` supplements the
existing web/worker/operator profiles with narrowly consumed rights. These must
be separately reviewed/activated before new queries or the worker run on a
retained environment. This source batch applies none of them there.

No new library, upstream fork, Redis or separate resident mail service is added.
The existing supervised TypeScript worker is extended. Direct ordinary-email
replies, inbound sender/thread trust, MIME handling and attachment ingestion remain
a later slice; current email copy directs clients back to the portal. Lark regular
mail and internal staff communication remain separate.

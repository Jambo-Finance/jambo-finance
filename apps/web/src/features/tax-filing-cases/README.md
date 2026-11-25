# Tax Filing Case Support & Administration

Codex chat `01a1609a-22ff-7db1-92f5-34267909a435`. This is the maintained guide
for Case support UI, services, verification and dated Case decisions.

Scope: Case conversations, filing-case administration and the owning server-side
client intake services. Conversation assignment grants support participation;
preparation has its separate pickup and approval rules. General customer,
account and technical tickets belong to their own workstream. Compose these
modules within the shared dashboards under the recorded module contract;
the isolated test hosts do not define a standalone dashboard.
The full local scope matrix is
`docs/architecture/ARCHITECTURE.md#shared-admin-dashboard-module-boundary`.

This is reusable React module content. The staff conversation/list APIs are
mounted. The separately owned Staff Workspace composes this module at
`/[locale]/staff/work/conversations` and its selected-case child route, using
one parent admission/session controller. No standalone dashboard or second sign-in
is introduced. Workspace activation and actual environment acceptance remain
separate from source composition.
The original loopback review uses synthetic in-memory operations. The connected
native-Auth runner uses these same components through `conversation-client.ts` and the server
workspace adapter against an owned disposable PostgreSQL cluster. That launcher
uses the current saved migration chain; its older receipts describe their tested
snapshots, not the current real database. The separate owner-local `0007` path
requires an explicitly authorized upgrade and refreshed review. Those historical
checks did not send live email. The maintained client/mail composition below
uses disposable delivery records and a fake mail sender.
The owner selected the responsive **Conversation inbox** composition. This visual
selection does not authorize live intake, preparation assignments or email delivery.

## How the code connects

`conversation-inbox.tsx` composes the existing list and conversation stores. A
42.5rem **content-container** breakpoint shows the permitted queue beside a selected
conversation; narrower tablet panes and phones use the same list/detail routes.
The shared Staff navigation is not replaced. `case-reference.tsx` shortens only
the visible UUID, retaining its distinguishing suffix and full accessible value.

The selected conversation has its own authorized read, including for a direct
link or a case outside the first queue page. The list route loads its queue
immediately. A detail route loads the queue when the layout makes it visible.
The parent supplies the current admission, epoch and selection callback.
Concealment, a viewer change or an obsolete route invalidates the old detail.
Navigation controls recheck live store state and pause during unresolved writes.

`conversation-contracts.ts` derives JSON result types from the existing server services using
type-only imports. Those imports disappear from the browser build: no database,
Auth server, session binding or token enters the client bundle. `ConversationOperations`
defines six operations: read, team, staff, reply, assign and revoke. Every successful
response includes `viewerUserId`, captured from the service's native binding in its
transaction resource recheck. It is never a browser claim or a second session lookup
after the operation. The controller checks it before merging pages or mutation
receipts. A mismatch clears case data and pending retry intent, and exposes only
the changed identifier so the parent shell can conceal its old admission.
This prevents mixing accounts in one view; it is not an authorization mechanism.

`conversation-controller.ts` owns the interaction state outside React. React's built-in
`useSyncExternalStore` subscribes to its stable snapshots. Each async operation
has an abort signal and generation; navigation, concealment or access loss makes
old results obsolete, including old denials. An abort stops accepting a result;
it cannot undo a request that a real backend may already have committed.

`conversation-workspace.tsx` renders metadata, chronological plain-text messages and the reply
composer. Management alone does not enable replies: the exact current reply grant
must be supplied. Message text/names are ordinary escaped React text, with no HTML
injection, linkification, attachment renderer or tax-document access. Authors use
the current viewer label or a known roster display name; unavailable historical
author names use an explicit generic participant label, not an invented client
identity. Times carry an explicit UTC label and localized date formatting.

`support-team.tsx` renders readable full display names and independent support and
founder/staff labels. Null names stay explicit. Primary support remains first;
other collaborators are not silently replaced. The on-demand native team dialog
has a scrollable body and reachable header/footer. Staff and client Case detail
fill their shells' conversation slots. The chronological history scrolls
independently and is keyboard accessible. The composer and pagination sit
outside it. The detail can scroll when essential controls exceed the available
height. The viewer's messages align right and other messages align left.
**Assign support staff** opens the existing authorized picker directly.
**View support team** opens the roster.
Conversation paging retains an independently expanded
team instead of collapsing it to the workspace endpoint's first25 rows. Team
names remain last-read display facts, not permission evidence; explicit workspace
refresh reloads them.

`support-staff-picker.tsx` renders only when current `pickSupportStaff` permits it. Native
labelled controls use full stable user IDs as values. Founder identity in the
directory says Founder; Founder contributing appears only on an actual granted
roster member. Duplicate/missing-equal names receive a disambiguating account
reference, not an email fallback or a claim of verified identity. Full reference
is retained if displayed suffixes would collide; this is local-page display help,
not proof that a name identifies a particular employee.

Additional support is the default and cannot accidentally demote the current
primary. Explicit primary replacement has a warning. Reason and reply fields
reject malformed/NUL text and explain UTF-8 limits rather than silently truncate.
Blank replies/reasons and conflicting operations cannot submit. These browser
checks improve feedback; the backend still validates and authorizes every request.

`conversation-workspace.css` uses current Outfit and theme variables, the existing Button and
native controls. `conversation-labels.ts` passes explicit labels from the two workspace message
catalogs; the global locale provider and Auth catalogs are unchanged. Swahili is
draft copy awaiting qualified/native review. The review does not approve a canvas
merge, new assets, preparation/review roles or a client-visible staff panel.

## Retry and access behavior

Each new reply/assignment gets one UUID. If the response is uncertain, retry freezes
the original body/person/grant/responsibility/reason/revision and key. It never
silently adopts a replacement grant or generates a new key for the same pending
request. Fields remain frozen until the uncertain result is resolved. A known
successful reply clears the draft and appends its receipt once. A known successful
assignment must be followed by a current authorized workspace read before the UI
confirms it. Failed refresh after success offers refresh, not blind resubmission.
Conflicting message pagination/reply/assignment work is serialized.

The current pending intents are memory-only. Full reload does not restore a queued
send, and no automatic resend occurs. Durable/offline drafts/outbox behavior is
not implemented by this component. Navigating away discards that view's local
intent; a later real view must load saved server history before starting new work.

401/403, a client-only response or a wrong-case envelope removes internal data,
picker selections and drafts. An old success cannot repopulate it. A hidden tab
conceals protected content; restoration fetches current access first. A draft can
return only for the same viewer, and an uncertain reply cannot acquire a new grant
through refresh. This component's concealment is presentation behavior, separate
from Auth's server enforcement and not a guarantee against capture. The connected
host also mounts the isolated staff-session controls: current server deadlines,
Keep working, Lock now, cross-tab revalidation and full native sign-in to resume.
There is no browser storage of conversation text or credentials. A completed
account setup or an unlocked view still grants no case/document permission.

## The backend is retained

The real services remain in `src/server/tax-filing-cases`. This feature
does not replace them with browser permissions or synthetic storage.

### Local guided intake persistence

The November 17 Journey/Account/Case batch extends `intake.ts` through the
explicit local `intake-guided.ts` adapter. Household, dependent, employer,
business and 1099 answers keep their stable source IDs, including incomplete
answers and retained hidden branches. Three additive tables in
`database/tax-filing-case-guided-intake.ts` store the current extension, each
command's frozen result, and immutable local Review and send handoffs. The SQL
draft remains outside registered migration history. The existing native
session, own-DRAFT scope, lock order, revision, audit and request-key rules
still govern the transaction. Omitted guided answers retain the saved extension;
an explicit empty object replaces it. The legacy three-answer hash is unchanged.

Receipt metadata comes from the trusted same-case mock file resolver. The
browser cannot submit receipt or safety claims with Save. Draft answers and
receipt snapshots commit with the core intake command and audit. Exact retries
return that command's frozen result after checking current access, even after
later saves. The normal application route retains its three-answer contract;
only the fixture supplies the guided adapter and its 256 KiB transport bound.
The JSONB storage checks allow 512 KiB for PostgreSQL's added formatting;
the client transport limit remains unchanged.
The adapter requires a private owned local PostgreSQL socket, a loopback origin,
both local feature switches and both queue-alert switches explicitly off.

Journey's shared pure checklist owns completion. The Case service validates its
facts using Account's shared predicate and binds a review token to the saved
revision, current file versions and simulated gates. A new Send requires all
five gates ready and all active document requirements complete. It records the
admitted user/session and exact reviewed snapshot while keeping the case DRAFT.
An explicit Not sure dependent answer can retain a null count and a question
for the tax team; Yes still requires a count. Uncertainty is never changed to zero.
Changed answers, files or gates invalidate an earlier token. Send changes needs
a fresh review and request key; an exact old retry returns its original
confirmation after fresh access checks. These are practice handoffs, not tax
software submission or proof of real identity, consent or file safety.

The November 23 repair initializes pristine local guided state before recording
its first guided command, including explicit adoption of an ordinary draft.
It retains basic answers and revisions. A missing current record after guided
history exists still refuses reads, new saves and fresh resume requests; it is
never rebuilt from an empty default. The factory test loads the actual schema
and review-model dependencies through its existing explicit source list.
The private repair passed all 16 guided checks: the original 14 scenarios, one
adoption/history scenario and their parent. The composed private W-2 candidate
also passed guided16, reviewed-facts31, preparation18, Account version1 and
submission4, and Staff workspace48 checks, with no failures, cancellations or
skips. Canonical and composed focused strict types, scoped lint, syntax and the
existing menu passed using Node24.22.1 and PostgreSQL17.11. The initial lint
failure exposed an existing missing native timer import in the Case suite; that
import was added and the affected lint and syntax checks passed. All four owned
process groups and nine disposable clusters were removed. These are local
service checks; browser timing and the below-two-second p95 target are unverified.
The [repair evidence](../../../../../docs/output/.tmp/guided-intake-repair-2026-11-23/verification.json)
records exact inputs, results and cleanup. The reviewed three-file repair is
uncommitted in the canonical source; the W-2 feature remains private. Live import and
both alerts remain off, with no real B2, retained database, push or deploy changes.

Run `pnpm test cases guided-intake` from the repository root. It requires the
existing Node 24.22.1 and PostgreSQL server tools and creates/removes only its
socket fixture. The existing menu selects `Guided intake persistence` in the
maintained Case suite. `createGuidedIntakeFixture()` installs the unchanged
0000–0010 migration prefix, then the additive draft and restricted runtime
grants. Its close method stops both pools and removes the cluster. The ordinary
fixture still checks current-source drift; the guided fixture keeps the full
historical assertions without treating later unregistered Staff schema changes
as part of historical 0010.

On November 17–18, all 15 native checks passed (14 scenarios and their parent),
using Node 24.22.1 and PostgreSQL 17. They cover persistence, partial answers,
frozen retries, competing revisions, malformed/forged/oversized inputs, closed
default routes, native revocation, all five gate denials, stale review tokens,
Send changes, dependent uncertainty and failed audit/command/handoff rollback. A 255,500-byte compact
review also saved successfully when PostgreSQL's representation exceeded
256 KiB. The fixture was removed
afterward. An initial restricted-runner attempt could not allocate PostgreSQL
shared memory. The approved local-process rerun passed. A later normal pnpm
invocation restored cached dependencies but found a missing root Node shim;
the passing named run used the already-installed pinned Node executable
directly. Case made no package or lockfile source changes. Account's separate
[native backend restart smoke](../../../../../docs/output/.tmp/account-native-guided-bridge.FxnyRoZe/smoke-result.json)
restored the same case, expanded answers and four exact mock receipts, rejected
a stale edit, and replayed a lost response without changing the revision. Both
child processes exited cleanly and its storage was removed. The shared Web
typecheck and scoped source lint passed.

The final combined Account browser run passed on November 18 after Journey's
inactive-source checklist correction. Failed uploads block the current document
requests; removing and restoring a request preserves its exact references and
restores its unresolved check. The default eight English/Swahili flows and the
native browser run cover that boundary. Restarting both the Next host and native
backend restored the same case, expanded answers and all five exact mock receipt
references. A lost response replayed one command and revision; a stale save was
rejected. Both hosts, backend generations and test files were cleaned up. The
refreshed interactive preview belongs to Account and Journey and may remain
while the owner reviews it.
[Final eight-flow receipt](../../../../../docs/output/.tmp/account-browser/run-nnE3yJ/review.json) ·
[Final restart and cleanup proof](../../../../../docs/output/.tmp/account-browser/native-guided-database-hxtq9k/restart-proof.json).

Warm local Chromium at 390 × 844 used Node 24.22.1, socket PostgreSQL 17.11
and a seeded native Auth session. Twenty attempts per flow had zero failures:
Save p95 20.9 ms, reopen 701.7 ms, Review 39.9 ms and Send 26.5 ms. Each
measurement ends at its visible usable result. These 80 samples meet the
two-second target for this local fixture; they do not measure Neon, a full
native sign-in ceremony or production traffic.
[Final Save samples](../../../../../docs/output/.tmp/account-browser/run-erRrvi/review.json) ·
[Final reopen, Review and Send samples](../../../../../docs/output/.tmp/account-browser/run-gZVqtO/review.json).
All consumed source hashes matched in the final runs. Journey also reported
49 unit checks, Web types, scoped lint and 71 English copy segments passing.
The unchanged Case service retains its 15-check native result. Earlier pinned
receipts remain as unique evidence for the source before this checklist fix:
[Save](../../../../../docs/output/.tmp/account-browser/run-POhOtI/review.json),
[reopen/Review/Send](../../../../../docs/output/.tmp/account-browser/run-aXkaD6/review.json)
and [restart proof](../../../../../docs/output/.tmp/account-browser/native-guided-database-HImB7D/restart-proof.json).

Journey's later fixture-only session bridge sends status, activity and lock
through the existing native session request handler, retaining private cookies
and the UI's sign-in IDs/revisions. Its browser run verified that real activity
advances the idle deadline without extending the absolute deadline; stale
activity returns 409. Lock now reaches the native lock and denies Intake and
mock file access while preserving all five references. This adds no new
revocation claim; the existing service and revocation coverage are unchanged.
The 80 warm samples again had zero failures: p95 Save 23.3 ms, reopen 704.2 ms,
Review 35.4 ms and Send 38.2 ms. Both native children exited cleanly and the
test hosts, socket database and mock files closed. Journey owns the separately
retained owner preview and returned the helper writer after syntax and scoped
lint passed. [Session-renewal/Save receipt](../../../../../docs/output/.tmp/account-browser/run-bgAFjd/review.json) ·
[Reopen/lock receipt](../../../../../docs/output/.tmp/account-browser/run-MrqGmC/review.json) ·
[Restart cleanup](../../../../../docs/output/.tmp/account-browser/native-guided-database-4TvF45/restart-proof.json).
No retained Neon, live mail, provider or deployment change follows from these
local checks.

### Server transaction and lock order

`transactions.ts` resolves the native Auth session before starting a short
READ COMMITTED transaction. It then locks involved users in ID order, checks
the actor's session, locks staff eligibility in ID order, and locks the case.
Reads take a case `SHARE` lock. Writes take `UPDATE`. Domain lock waits are
bounded. The service rechecks session and resource access after waits, before
writes and before commit on the same connection. Late expiry rolls back
earlier writes. Auth's ordinary session API runs outside those locks so its
expired-session cleanup cannot contend with the current transaction.

### Creating an own draft

`creation.ts` starts an individual-return draft for the verified current
account. The `(created_by_user_id, creation_request_id)` key coordinates
concurrent creation. A second READ COMMITTED statement reads and locks the
case after a conflicting insert settles. New case, own client membership,
`tax_filing_case.created` and `client.granted` audits commit together. An exact
retry requires current membership before comparing input or reading the case.
An unrevoked membership and unchanged payload return the current case and
membership revision. A changed valid year conflicts. A revoked membership is
never repaired. Different request keys may create drafts for the same year.

### Assignment and revocation

`support-assignments.ts` requires current handling and management eligibility
plus retained controlled-founder evidence. Assignment accepts the target staff
ID and primary or escalation role. Revocation accepts the exact grant ID.
Both require the case revision, reason and request UUID. The transaction
discovers existing grant owners first, then rechecks that snapshot under the
case lock after founder authorization. A stale snapshot requires refresh.
Replacing a grant revokes the old slot and inserts a new UUID with the target's
current eligibility revision. The grant, case revision and audit commit together.
Reply sequence changes do not advance the assignment revision.

### Replies and reads

`conversations.ts` checks the exact active staff grant or client membership
generation before it looks up an existing reply. It normalizes line endings,
trims and bounds text to 32,768 UTF-8 bytes, and rejects NUL and malformed
Unicode. An exact retry returns the same reply. Changed text with the same key
conflicts. Message number, reply and audit commit together. History defaults
to 25 messages and caps at 50. Message numbers are decimal strings in JSON.
Suspended staff can still exercise their separate client membership. Membership
writers must lock the user and case and advance the membership revision.

### Named support roster and founder-only picker data

`support-team.ts` returns the roster to current managers and staff with an
effective case grant. Pages default to 25 and cap at 50. Primary comes first,
then stable user ID. The cursor contains the support role and user ID. A row
contains only user ID, grant ID, full display name and founder/support roles.
Missing names stay explicit. Names and eligibility are current display facts.
The founder-only picker has its own user-ID cursor and returns only user ID,
full display name and role. It reuses controlled bootstrap provenance and
current eligibility. Assignment rechecks the selected handler under lock.
The first bounded roster and picker permission appear only in internal
workspace responses. Client membership grants neither.

### Tax filing case lists

`case-lists.ts` defaults to active own-client memberships. Staff scope uses
effective grants and manager scope requires active management capability.
Pages default to 25 and cap at 50. The `(createdAt,id)` cursor preserves
PostgreSQL microseconds. The service locks the bounded candidate IDs in stable
order and rechecks current permission. A changed page fails closed with
`TAX_FILING_CASE_ACCESS_CHANGED`. Internal rows include only the effective
primary handler's display projection. List reads write no business or audit rows.

### Mounted API boundaries

The exact Staff POST endpoints are `/api/tax-filing-cases/workspace` and
`/api/tax-filing-cases/inbox`. The shared entry validates configured ingress,
method and path before loading a private handler. Both Staff endpoints require
current support eligibility and a transaction-bound access check. The inbox
accepts explicit staff or manager scope. The bounded body reader enforces
204,800 bytes for workspace and 4,096 for inbox, strict UTF-8 and a five-second
stream deadline. Unsupported methods close. Replies are private and no-store.
The native Auth endpoint limiter does not automatically rate-limit these APIs.

| UI port | Existing server operation when transport is authorized |
|---|---|
| `read` | `readTaxFilingCaseConversation`, plus the server-resolved viewer ID |
| `team` | `readTaxFilingCaseSupportTeam` |
| `staff` | `listAssignableSupportStaff` |
| `assign` | `assignSupport` with expected revision and original request key |
| `reply` | `replyAsStaff` with exact grant and original request key |
| `revoke` | `revokeSupport` with exact roster grant, expected revision and original request key |

A **client-side host** creates the controller and its browser transport.
Do not pass this function-bearing controller/port from a Server Component as
serialized props, or pass database service functions into the browser. A production
transport must resolve current request identity, enforce applicable Auth
resource policy, validate Origin/CSRF and use private/no-store responses. The mounted case dispatcher supplies those checks. `conversation-client.ts` supplies the reusable browser
transport; `server/tax-filing-cases/conversation-operations.ts` delegates to the real
services without opening an outer transaction. `conversation-handler.ts` supplies an
reusable POST handler requiring an explicit trusted origin and resource-policy
callback. It bounds request size/time, sanitizes errors and prevents caching.
The connected host supplies `recheckTaxFilingCaseSessionAccess` on each case transaction.
That guard delegates to Auth's `recheckSessionAccess`; it includes current
session/factor/action policy rather than setup alone. The application chooses the staff or client timing
profile from current database staff-record presence under the actor's user lock.
That choice grants no staff authority. `lockActor.assertSessionAccess` runs the guard after
native session revalidation at existing post-wait, pre-write and final boundaries.
No default-connection session lookup runs beneath those locks.

Auth requires verified email, one verified authenticator, the acknowledged current
recovery batch and valid native factor evidence. TOTP proof must match the current
authenticator generation. Passkey proof must identify the exact current owned
credential, which is share-locked across the protected operation; deleting an
unrelated passkey does not invalidate that proof. Password-only, changed-factor and
recovery-code sessions cannot enter protected case work. Recovery-code evidence
is recorded and restricted; active-authenticator recovery/replacement is not
implemented by this integration.

The durable sign-in-group policy enforces staff idle locking after five minutes
and client idle locking after fifteen minutes, with a warning in the last minute
and an eight-hour absolute limit. Background status reads, polling and autosave
do not renew activity. Lock now blocks the current group on the server; full
maintained sign-in creates a new group while the old group stays locked. Auth's
founder-original-export action additionally requires factor evidence no more than
five minutes old; it supplies no export grant, custody check or export UI.

The facade snapshots this server-selected callback for read/team/directory/
assignment/reply/revocation. Creation, client reply and revocation also accept it. Inbox
listing now accepts the same third argument, for example
`listTaxFilingCases(headers, {scope: 'staff'}, policy)`. A caller must supply its
approved policy; optional service arguments do not silently strengthen existing
callers. Case membership, current staff eligibility, exact support grants,
preparation, document custody and signing authority remain independent checks.
Mounted writes always supply the callback. Assignment/revocation also
check retained founder provenance in the transaction, including before a stale
lock-target snapshot can disclose a conflict. UI visibility is not authority.

The mounted Staff inbox and workspace `read` instead use
`lockTaxFilingCaseStaffReadAccess` on the Case transaction. Auth locks the
current native session, retained policy and exact factor proof once. At entry,
after Case locks and before returning data, the guard checks the bound session,
retained sign-in and current PostgreSQL clock. The same transaction locks
Staff eligibility and checks the list scope or case grant. Its viewer identifies
the response. Direct client reads, the team and picker reads, and writes use
their existing policy paths.

## Conversation list and shared shell contract

`conversation-list.tsx` renders `list-controller.ts` state using `list-labels.ts`.
`list-client.ts` sends explicit staff/manager scope and keyset cursor to POST
`/api/tax-filing-cases/inbox`; scope is a requested view, never a browser role.
Each page replaces the previous page, keeping data bounded. Primary support is a
last-read display fact, distinct from preparation responsibility. Additional
participants stay in the selected conversation roster. Client-scope responses
cannot enter this internal list. Server type references are type-only imports.

The parent creates both controllers on the client. Bind list `onConceal` to
conversation `conceal`, and `onViewerChanged` to conversation `invalidate`.
On lock, hidden tab, account change or admission loss, conceal both synchronously.
Restore only after current session admission plus fresh authorized list/detail
reads. Refresh the list after known grant/revoke success when returning to it;
no realtime synchronization is claimed. Callback reentrancy, aborts and epochs
prevent old results from restoring cleared content. No private drafts enter storage.

The revoke control uses the selected roster member's exact grant ID, a required
reason and explicit confirmation. Uncertain retries retain original grant,
revision, reason and UUID. A known saved removal followed by failed refresh offers
refresh, not resubmission. Server checks still decide every action.

## Mail and document boundaries

The client case conversation is mounted at
`/[locale]/dashboard/tax-filing-cases/[caseId]/conversation`. The previous Account
URL redirects to the same case in the same locale. Its controller uses the
shared client parent and binds results to the current native user, session and
policy generation. The client-only API requires current client membership even
when that account also has an Admin role. The conversation link on Dashboard
Intake is available independently of identity-review approval.

An uncertain send retains its original request ID and body. A first-page history
refresh cannot establish that the write failed, so it cannot release that retry
state. Hidden, locked or changed Account state conceals content and invalidates
stale completions. Founder assignment/revocation stays in Staff Workspace.
On tab return, the Account frame preserves the admitted page height and the
conversation skeleton stays visible while current case access is checked. A
denied read reveals the retry state without mounting the conversation.

The browser does not call `src/server/email.ts`. The reply service atomically
stores the message, audit, encrypted delivery intent and ID-only job for each
currently verified active client participant other than the author. Recipient
reads take no new user locks after the case lock. A locale preference binds
to that participant's membership revision. The worker rechecks message
correlation, membership, verified address and expiry before sending. Clients
see their own email progress. Authorized staff see aggregate progress without
addresses or provider IDs. Accepted and in-flight sends cannot be recalled.
The worker submits eligible notices through ZeptoMail using the configured Lark
Reply-To when set. Service acceptance is recorded separately from inbox delivery.
The owner confirmed the historical `CASE-0513699-K7M4` inbox receipt, protected
sign-in return and reply reaching Lark. That send remains held; its original
threading and full sender-verification headers are unrecorded, so it does not
establish trusted automatic import. [Case acceptance](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#case-notice-and-reply-to-lark).

Mail includes the full reply and a permission-checked link based on
`PUBLIC_APP_ORIGIN`, independent of the request's host. It keeps the
Account URL required by the delivery validator. That URL redirects to the same
Dashboard conversation on the moved build. Live email import is not active, so
incoming replies currently remain in Lark. The agreed automatic-import direction
is described below.
Migrations `0013` and `0014` register the preference and delivery changes.
The existing web, worker and operator roles consume scoped grants. Attachments, document links, preparation, custody, export and signing retain
their own permissions. Whole-host normal RAM remains a measurement target.

### Incoming email replies — local preparation

#### Original email preservation and Admin controls

**Owner direction — November 21, planning only.** Automatically save each exact
incoming original `.eml` once when the scoped worker first reads it. Add an
eligible reply to its Case conversation automatically after sender, thread and
current-access checks. Repeated reads and retries reuse the original and import
receipt; they do not repeatedly export a growing thread. Create archives/packages
only off-season. Retained originals must remain available for immediate download
under the existing access rules; that is a requirement, not verified readiness.

The selected flow is: **Lark → bounded read-only capture → recheck current source
scope, epoch and lease → preserve and verify the original → verify sender, thread and
current Case access → commit the reply
and receipt → advance the checkpoint.** Off-season archive work later indexes
the retained evidence. Preservation is separate from archive creation. This is
capture when the worker reads Lark, not a guarantee of saving at SMTP arrival;
mail lost before that read remains an exception. Portal messages stay immediate.

| Consideration | Save the original on first capture — selected | Collect the original later — compared alternative |
| --- | --- | --- |
| Conversation | Automatic after successful preservation and admission. A storage failure waits for recovery. | Automatic admission would require a replacement evidence/recovery contract; current code does not support deferring the first durable original. |
| Evidence | Keep exact bytes and the verified version/hash receipt before the Case write. | Still read the full email now for signature checks and retain exact sender/thread/source evidence. A hash, UID or parsed body cannot recreate a later missing original. |
| Recovery | Retained bytes support authorized integrity checks/recovery after later mailbox loss. Any admission retry still needs current source/epoch checks. | Deletion, moves, epoch changes or provider retention can make later collection incomplete. Missing originals require a visible exception, never invented custody proof. |
| Cost and work | Store each original once; no per-reply archive or whole-thread copy. | Defers some storage charges, but eventual retained bytes are similar and a second collection/reconciliation workflow is needed. No measured cost or latency saving is claimed. |

**Admin backlog.** Staff Workspace & Navigation owns the shared Admin
presentation. Provide a permission-checked status view with the last successful
check, pending/failed/review items, and whether each permitted original is saved
and verified. Keep Case status, archive verification and retention holds separate.
Proposed actions are **Check for missing emails**, **Retry failed preservation**
and **Verify preserved original**. The owner approved Staff's local view labels
and permission proposal; domain endpoints, grants and action bounds remain
pending. New capture or retry of a reply not yet admitted uses
the same source lease, sender, thread, current-membership, expiry and duplicate
checks as automatic admission. Checking the integrity of an already admitted
original instead requires current access to that retained record and its pinned
receipt, version and hash. It must work without Lark availability, current DNS
signature keys or an unexpired old email parent; it does not verify a new reply.
Historical recovery is evidence review, not permission to publish an old reply.

**Manual operation proposal.** After current authorization, acknowledge a durable
operation ID promptly and show its progress. Bounded, resumable background work
owns mailbox reads, storage and signature checks; the browser request must not
run the collection or wait for it to finish. Repeated clicks reuse the same
operation where appropriate. Concurrent manual and automatic work must preserve
the source fence and checkpoint, without resetting its epoch or skipping an
earlier pending UID. Neither path may duplicate messages, resend mail, renew
expired reply authority, reopen a Case or move/delete Lark mail.
Do not expose credentials or infer unrestricted original exports from Admin
status; client own-record access, assigned previews and separate custodian
export/recent-verification rules remain.

**Incomplete capture.** A storage outage leaves work pending for bounded automatic
retry after recovery, with no Case write or checkpoint advance without verified
custody and a committed receipt. Exact retry limits remain to be chosen. Oversized
or incomplete messages park or fail visibly. Unmatched, unsupported and rejected
messages need restricted review and their own retention decision: current code
can preserve raw bytes before sender/content review, which does not associate
them with a client Case or make attachments accepted tax documents.

**Ownership and remaining work.** Case owns admission, receipts and review;
Staff owns the status/actions UI in the existing shell; Monorepo owns approved
storage/runtime integration and restricted roles; Mail owns outbound RFC proof.
General tickets remain separate. The raw-email provider/profile, retention and
hold/disposal policy remain open; this decision does not select S3 or B2 or
change the standing tax-original baseline. The current importer already requires
verified raw custody before the Case write. Actual store readiness, automatic
sender verification, schema/grants, runtime composition and Admin endpoints/UI
still need their separate acceptance before activation.
This incoming-original decision does not establish automatic storage of outgoing
Zoho originals. Provider RFC metadata cannot recreate an outgoing `.eml`, and no
automatic raw-download API has been accepted. Outgoing-original scope and
acquisition remain open for the future evidence catalogue.

**Staged acceptance, not tests run by this planning change.** First use synthetic
fixtures to prove exact-byte restore, duplicate/conflicting messages, concurrent
manual/automatic retries, partial storage/database failure, lost acknowledgment,
restart/checkpoint recovery, missing/moved/oversized email and epoch changes.
Verify pending-reference bounds, stale permissions/revocation, expired or
ambiguous parents, review-only historical recovery and hold/access separation.
Verify that an authorized integrity check still works after the old email parent
expires or Lark/DNS becomes unavailable, without admitting a new reply.
Then test permitted status/actions and concealed states across viewports and
locales; measure usable controls, status reads and durable operation acknowledgment
against the ordinary warm UI p95 target below 2 seconds. Measure background
collection and mailbox-to-conversation delay separately. A later approved one-reply
pilot must prove actual preservation and restore before broader activation.

Live import and both shared alerts remain **off**. The held original is untouched.
This plan authorizes no source, schema, real-data, provider or runtime changes.
[Staff Admin backlog](../staff-workspace/README.md#original-email-status-and-manual-controls--backlog)
and [Mail's provider, history and cost findings](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#original-email-timing-comparison-november-21)
support this single plan; their planning entries do not activate the feature.

##### Next implementation batch and proposed operating choices

**Current recommendation — November 21; validation only.** The owner's latest
cost-first direction and Monorepo's completed comparison make **B2-first
validation** the leading candidate for new incoming email originals: one private
B2 primary, one separately administered B2 recovery account using native Cloud
Replication, and provider-managed SSE-B2 encryption. This supersedes the earlier
S3/KMS plus B2 copy and intermediate S3 plus AWS-managed-backup recommendations;
it is not an owner selection, provisioning approval or a tax-original policy
change. Use the existing worker, Case history and guarded automatic/manual retry
path. Do not add a second importer or custom copier when the provider can supply
the required behavior and its acceptance checks pass.

The signed-author/evidence batch is complete on local branch
`codex/case-sender-evidence`, commit `a5149749`: 105 synthetic checks, isolated
production build and lint passed. Main and its dependencies were not changed.
[Actual commit, scope and cleanup](../../../../../docs/output/.tmp/case-sender-evidence-52vbb9gc/verification.json).
The earlier private 44-adapter rehearsal remains historical evidence, not the
current result. The next proposed coding batch composes one synthetic Case,
Mail's exact-one-ID/deferred-send safeguard, and migration/restricted-grant
rehearsal in a disposable database. It does not require a real store or activate
import. No new coding approval follows from this reference reconciliation.

**Store once, organize by reference.** The Case catalogue supplies virtual
year/Case/subfolders over exact approved artifact versions; another view or
folder does not copy their bytes. Keep one working original per immutable
artifact version and one independently controlled recovery set. Do not create a
permanent ZIP at Case closure or rewrite a growing email thread after each reply.

```text
Tax year / Case reference       (catalogue, not another physical copy)
  Tax documents               -> approved artifact + exact version/hash
  Conversation                -> Case messages + original-email references
  Signing and filing          -> exact reviewed/signed/submission evidence
```

A replacement, safe preview, reviewed return revision or original MIME message
can be a distinct required artifact. An EML can itself contain quoted history
and attachments. Do not discard those bytes, flatten versions, globally dedupe
across Cases or replace originals with links merely to claim lower storage.
Reusing an already admitted artifact reference is different from inventing an
original. The outgoing-original row in the budget assumes a future producer:
trusted Zoho RFC metadata is not raw MIME, and automated outgoing EML acquisition
is still missing. Missing required evidence prevents a complete-package claim.

Individual authorized downloads retain the immediate-access requirement;
actual retrieval and custody readiness must still be proved. In the off-season,
a separately authorized custodian may request a temporary Case ZIP from a pinned
export manifest. The worker prepares it in the background and expires it after
24 hours. A matching unchanged manifest/scope/format may reuse a completed package
within that original expiry, after current authority is checked again. Archives
organize retained records; they neither replace recovery nor reset retention.
The first bundled export remains within the existing original-export authority;
client own-record access and assigned-Staff previews are separate.

**Optional lossless per-object encoding, not selected.** Evaluate built-in,
stable [Node gzip](https://nodejs.org/download/release/v24.22.1/docs/api/zlib.html)
and its [standard format](https://www.rfc-editor.org/rfc/rfc1952) first for text,
EML, logs and database exports; Node 24.22.1's Zstd API is experimental even
though the [Zstandard format](https://meta.github.io/zstd/) is stable. This is
not a dependency or format selection. Compress before provider encryption;
compression is not encryption. Keep the original byte hash/size, encoded-object
hash/size and codec/version in the immutable receipt, and prove exact original
recovery after decrypt/decode, without re-rendering, stripping or normalizing
signed PDFs or EML. PDFs, JPEGs and already compressed files may gain
little; claim no saving without representative synthetic measurements. The
current raw-custody contract has no transparent codec, so this requires a
separately reviewed change, not an endpoint or filename substitution.

Keep individual objects and current holds/authority; avoid a solid Case/year
pack that couples random access and different retention schedules. Archive
limits count decoded original bytes, with bounded decode memory/time; encoding
cannot bypass existing size guards. On-demand delivery ZIP remains separate.
A verified compressed replacement does not authorize deleting a retained/locked
original. Keeping both during transition may add bytes before approved disposal;
the current cost model assumes no compression saving.

| Choice | Recommended proposal | Alternative or acceptance boundary |
| --- | --- | --- |
| Incoming originals | Private B2 with SSE-B2 is the first validation candidate for incoming originals, using opaque keys and exact version/hash receipts. Account, bucket and region profiles still require approval. Existing tax-original S3/KMS policy stays unchanged. | S3/KMS plus AWS-managed protected backup remains an alternative with less connector adaptation, subject to service, protection, restore and cost validation. Cross-provider S3/B2 recovery remains an alternative when provider independence justifies its extra integration. Neither is selected. |
| Encryption | Validate provider-managed SSE-B2 for both copies, with separate account administration and least-privileged application credentials. No new application key system is proposed. | Provider-managed keys are a product/key-control choice, not equivalent to customer KMS or proof of compliance. Owner acceptance remains open. The current AWS-specific custody adapter is not changed by swapping endpoints. SSE-C requires separate key/recovery handling and cannot use B2 native replication under the reviewed contract. |
| Recovery | Use B2 native Cloud Replication to a separately controlled B2 account. Preserve independently recoverable originals, Case/catalogue links, destination version receipts and record-policy/hold facts together. | Two B2 accounts retain provider-wide outage risk. Replica IDs differ; later metadata/hold updates must not be assumed to propagate. Restrict capture, recovery and deletion authority separately. Primary credential loss must not remove recovery access. Native replication does not back up the Case database or catalogue. |
| Recovery targets | Propose a 24-hour independent Case/database loss window with daily portable exports, and recovery of the catalogue, usable access and one priority routine Case within four hours. Monitor actual bytes and catalogue recovery together. | Targets require owner acceptance and measured proof. B2 has no fixed 15-minute replication guarantee. Daily independent exports can lose up to a day after database/account loss; managed PITR does not close that gap. Full-vault elapsed restore time is separate and unproved. |
| Retention | Classify by content/use. Propose four years from later due/filing only for selected substantive Case evidence, extended to the longest applicable class/hold deadline, with a documented business reason and ERO/counsel approval. Routine covered customer information is disposed of no later than two years after last service-related use absent a documented exception; this is not a minimum. | No blanket three-, four- or seven-year email TTL. Federal authorization, due-diligence, paid-preparer and state clocks differ. Automatic deletion/version expiry stays disabled until approved classification, holds and downstream disposal are implemented. |
| Review and incomplete mail | Triage restricted unmatched/attachment/unsupported items within two business days; review at 30 days and escalate unresolved items at 90 days. Propose deletion review 30 days after an irrelevant/rejected classification, with no hold or evidence use. | These are proposed business periods, not legal minima or enabled deletion. Partial bytes are not an original; propose seven-day cleanup only for proven disposable partials after review. Minimized logs: 90 days; security/disposal audit: one year, subject to policy approval. Recovery copies/keys follow their protected records. |
| Admin authority | Propose active Admin status plus an explicit mailbox-scoped status/Check/Retry grant. Current record/custody permission separately governs saved-original verification; per-Case details remain resource-checked. | These operation grants and durable controls are not implemented. Original export remains separately granted to named co-founder custodians with the existing five-minute assurance rule. Any extension to named non-founder Admins needs explicit approval. Hold placement/release/disposal authority and the proposed two-custodian procedure remain separate; no Admin label grants export or disposal. |

The completed [Monorepo comparison and cost receipt](../../../../../docs/output/.tmp/raw-email-operating-choices-2026-11-21/b2-first-validation.json)
records the reviewed [native replication](https://www.backblaze.com/docs/cloud-storage-cloud-replication),
[destination permissions](https://www.backblaze.com/docs/cloud-storage-create-a-cloud-replication-rule-with-the-native-api)
and [encryption](https://www.backblaze.com/docs/cloud-storage-server-side-encryption)
findings. This reconciliation reuses that review; it performs no new provider
research, account access or capability test. The record includes the pricing
assumptions and known gaps, rather than establishing live readiness.

Before choosing B2, prove the existing custody contract through its adapter:
conditional create-once behavior, concurrent/conflicting writes, lost write
acknowledgements, bounded cancellation, exact-version/hash readback and refusal
of ambiguous history. Conditional creation is unverified, not declared
unsupported. Prove destination file/version mappings, hold changes and recovery
after primary-account credential loss. Native Object Lock availability does not
approve a retention schedule or prove that a source hold reaches the replica.
Case/database catalogue recovery and usable access authority must be tested with
the bytes; file replication alone is not a complete Case restore.

The [official B2 MCP](https://www.backblaze.com/docs/cloud-storage-connect-ai-clients-to-cloud-storage-operations-using-b2-mcp-server)
remains optional operator tooling, not an application integration or a trust
shortcut. No tool, account or storage connection is installed here. Packaging
remains off-season; encoding and replacement/disposal need separate acceptance.

Retention approvals must use the actual record class and trigger: federal
authorization/SID evidence uses the later due/IRS-receipt clock; covered
due-diligence uses the latest applicable instruction trigger; preparer copy/list
uses the applicable July–June return-period rule; applicable California records
have their own four-year clock. The [maintained retention baseline](../../../../../docs/JAMBO_MVP_LIVING_GUIDE.md#106-retention)
and [IRS authorization FAQ](https://www.irs.gov/e-file-providers/frequently-asked-questions-for-irs-efile-signature-authorization),
[Form 8867 instructions](https://www.irs.gov/instructions/i8867),
[26 CFR 1.6107-1](https://www.ecfr.gov/current/title-26/section-1.6107-1),
[FTB retention](https://www.ftb.ca.gov/tax-pros/efile/e-file-calendars.html#retention)
and [FTC disposal rule](https://www.ecfr.gov/current/title-16/section-314.4)
separate legal minima/exceptions from the proposed business periods. A hold
blocks disposal; it does not grant access or renew live reply authority.
Disabling deletion is a temporary safety boundary, not a justification to retain
everything indefinitely: every saved unmatched/rejected original still needs
classification, an assigned reviewer and the review/escalation dates above.
Propose the named Operations Admin as accountable schedule/disposal owner, with
Tax Practice/ERO and legal approval: identify the actual person before live
collection, review the first 30 days after activation and quarterly thereafter,
and supervise approved disposal. The 90-day log/one-year audit proposal excludes
custody receipts, signed-verdict/source provenance and hold/disposal evidence
needed with retained records; those follow the applicable protected-record class.

**Concrete recovery proposal, not a guarantee.** Keep the model's daily
portable database export with 14 daily and 12 monthly snapshot reserves, stored
under separately controlled recovery authority. The applicable record schedule
and holds still need approval; the seven-year cost horizon is not a retention
rule. File replication must record the destination's own version/hash receipts;
source IDs, metadata and hold changes are not assumed to propagate. Count a
recoverable point only after its database/catalogue snapshot, referenced exact
replica bytes and usable access authority are verified together. Measure age
from the snapshot's data cutoff, not its later verification/completion time. Existing
S3 tax originals need their approved recovery path; B2 native replication does
not copy S3 data by itself. A whole-Case B2 move remains a separate policy choice.

| Proposed recovery rule | Measurable response |
| --- | --- |
| Copy/catalogue monitoring | Check after new-copy/export work and every five minutes while pending work exists, using the existing worker/status facilities; add no whole-host keepalive or empty DB polling loop. Surface the first failure. |
| Warning | Escalate unverified file-copy lag of one hour, or a jointly verified recoverable data point approaching 20 hours old, to the named Operations Admin. |
| Missed 24-hour target | Mark recovery unhealthy. Pause new email admissions and archive publication at a safe boundary; preserve the earlier UID, originals and pending work. This is a scoped pause, not an automatic stop of all portal work, and cannot repair the prior at-risk interval. |
| Resume | A permitted operator verifies outstanding bytes, destination receipts, catalogue snapshot and usable recovery access before a recorded resume. A click cannot reset the first failure or conceal a missed target. |
| Exercise | Monthly sample of 1% of retained files and quarterly restoration of one complete Case plus the catalogue/database evidence needed to use it; repeat relevant proof after key, provider or permission changes. |

Daily exports leave an up-to-one-day interval before transfer/verification
delay; a newer unverified snapshot does not remove it. A 24-hour target may
therefore be missed. Validate it or revise frequency, cost and the accepted
loss window before activation. The four-hour goal concerns the catalogue/access
path and one priority routine Case after primary-account loss. Bulk-vault time must be measured against actual
data volume, bandwidth and trusted restore capacity; its provider fees are
separately modeled. Two B2 accounts share provider-wide failure risk, so this
plan promises no continuous access during a B2-wide outage. If that independence
is required, select and price the cross-provider alternative. Ordinary healthy
primary downloads and disaster recovery are different availability promises.

| Capture/retry proposal | Bound and outcome |
| --- | --- |
| Poll and concurrency | Every 30 seconds; one outstanding poll and one worker per selected mailbox. After initial durable-state load, empty IMAP polls keep result hints in memory without acquiring a DB lease. |
| Work and lease | Existing maximum 25 messages, 4,096-UID search window and 1 MiB/message. Propose 180-second lease and 90-second overall batch budget with cancellation/settlement; a run need not finish all 25. |
| I/O deadlines | Preserve existing 10-second evidence boundary, 5-second lock and 10-second statement limits, 15/10/30-second Lark connection/greeting/socket limits and 30-second storage-operation bounds. Overall cancellation remains authoritative. |
| Missing parent reference | Propose explicit 15-minute wait, 30-second retry and at most 31 attempts, then durable private review. The deadline wins; a 31st admission is not guaranteed. This cannot extend the original seven-day admission expiry. |
| Transient outage | Delays 30, 60, 120, 300 seconds, then 900 seconds, capped at 12 failed attempts or two hours from first failure, whichever comes first; escalate to Admin. Persist attempt/deadline and next-attempt, so restarts/lost acknowledgments cannot reset the budget. |
| Other outcomes | Empty is not failure; lease contention waits 30 seconds without charging message attempts. Invalid/revoked/expired/ambiguous evidence goes to review/refusal. Oversize/epoch change parks. Preserve the earlier pending UID and never reset epoch, skip, resend or reopen. |

Persist a mailbox/operation `nextEligibleAt` with immutable first-observed,
first-failure, deadline and source-epoch facts. A blocked checkpoint does not
authorize reading/uploading the same bytes every 30 seconds: automatic and
manual entry points honor the later message/scope retry time before another
capture or DB claim. Startup reloads that schedule; it does not reset it.
At exhaustion, stop automatic attempts and expose review. Routine manual Retry
cannot reset the budget. Propose an authorized Admin repair/recheck with a reason
and one bounded recovery attempt, preserving the original facts and live expiry;
failure returns to review without a new automatic budget. A successful commit
or confirmed prior receipt resolves the operation idempotently.
Manual Check starts only from the existing authorized cursor/epoch and uses the
same 4,096-UID, 25-message and 90-second ceilings. It cannot initialize a source,
backfill history or reset an epoch. Failed custody leaves the earlier UID blocked;
never manufacture a review/import receipt to advance. Later replies in that
mailbox can consequently pause until authorized recovery resolves the blocker.

The generic outage ledger, batch scheduler, Admin operation API and escalation
are future composition, not existing features. Staff's separately authorized
local view must show normal-app controls as unavailable until real contracts
exist; an isolated synthetic fixture may exercise them without claiming a real
queued operation or treating mailbox `updatedAt` as a successful check.
Synthetic clocks should prove
the proposed budgets without timed sleeps. A controlled one-reply pilot stops
at its exact terminal receipt; broad scheduling remains off.

**On-demand package execution — proposed first-pilot limits.** Reuse the
supervised worker/image and durable job infrastructure with a distinct archive
queue and restricted source-read/temporary-write-cleanup credentials. There is
no archive consumer, ZIP dependency or streamed archive-output adapter today.
The current raw-mail adapter buffers at most 1 MiB and is not a large-package
uploader. The current worker filesystem is read-only, with only its mail-socket
volume writable and no declared CPU/memory/PID caps or archive scratch mount.
Do not place archive scratch in that volume or impose archive limits on the
shared mail process. Prove separately supervised bounded archive execution;
this proposes no new permanent server or purchase.

The default path is sequential source read -> ZIP STORE -> private multipart
output with backpressure, followed by exact-version package readback and hash/
entry verification. Do not hold a whole file or ZIP in memory or silently stage
a whole ZIP on disk. A reviewed maintained ZIP implementation is still needed;
Node compression alone is not a complete ZIP writer. Any necessary scratch
fallback needs its own private bounded mount and host approval before use.

| Planning boundary | Conservative proposal to prove, not current VPS capacity |
| --- | --- |
| Admission/concurrency | One outstanding archive job globally, queued or running; one active viewer/Case/manifest/scope/format request. Exact retries return the same operation. Other requests receive a bounded busy outcome rather than an unlimited backlog. |
| Input/output | At most 500 files, 512 MiB summed exact source bytes, 128 MiB per file and 544 MiB final output. Cap manifest and ZIP-entry metadata at 1 MiB each and sanitized entry paths at 240 UTF-8 bytes. No recursive extraction, traversal, collisions or partial-success ZIP. |
| Streaming | One source GET and one 8 MiB multipart part in flight at a time; aggregate application-buffer target at most 32 MiB, including upload buffers. Use backpressure and no recompression first. This is not a total-RSS estimate. |
| Isolation | Proposed total RSS target at most 256 MiB, hard limit 512 MiB, 0.5 CPU and 64 PIDs for the archive execution only. Enable none until constrained-memory synthetic proof and owner-reported host headroom are accepted. |
| Attempt/lease | Absolute 15-minute monotonic attempt budget, 60 seconds without progress, and a separate archive queue with expiry 900 seconds, heartbeat 60 seconds and attempt-fenced touch every 20 seconds. Heartbeats do not extend the absolute deadline. Do not reuse the mail attempt/heartbeat rules. |
| Retry | At most two transient retries, after one and five minutes, inside the original 30-minute request deadline including cleanup. Each attempt is capped by remaining time; three full 15-minute attempts are not promised. Cleanup/settlement precedes retry. Auth, missing/corrupt evidence and limit failures require review, not automatic retry. |
| Temporary retention | Ready output expires after 24 hours without extension on reuse. Propose hourly cleanup of expired exact versions and incomplete uploads, with deletion failure visible and escalated. Deny access immediately at expiry even if physical cleanup is delayed. |
| UI | A short authorization/job-intent transaction returns a durable operation ID/status; target warm acknowledgement/status p95 below 2 seconds. Archive duration, queue availability and download transfer are measured separately. No DB transaction spans file transfers. |

The routine budget's 251 objects/155 MiB per Case is a test workload; it is not
measured production usage. The large profile's 1,166 objects/1,250 MiB does not
fit this first pilot. Reject it before generation and keep the permitted
individual-download path; splitting or larger execution limits need separate
acceptance. Neither this table nor a passing small fixture establishes safe VPS
capacity. Monorepo needs owner-reported RAM/CPU/cgroup limits, available headroom,
current Web/mail peaks and bandwidth/storage allowances before any host rollout.

Pin the exact manifest revision, source versions/hashes/sizes, export purpose
and scope. Generate Case-scoped ZIP paths from that approved manifest, not raw
attachment filenames; reject absolute/traversal paths, symlinks and normalized
name collisions. Check current original-export authority at enqueue, execution,
each source acquisition, publication and download/reuse grant; preserve the existing
recent-verification requirement. Reassignment/revocation, a changed manifest or
lost attempt fence cannot borrow an earlier grant. Do not include arbitrary
bucket folders or quarantined/unapproved files. A missing/corrupt required entry
fails the whole package. Only verified finished output gets a ready receipt.
Provider snapshots or console downloads do not supply this application contract.

Use a separate private ephemeral bucket by default, or prove equivalent policy
exclusions. A prefix alone cannot bypass bucket-wide Object Lock or replication.
Reproducible temporary packages must not enter long-term recovery or locks;
originals, catalogue and applicable holds remain protected. If the package itself
is unique held evidence, route it to approved custody instead of deleting it as
"temporary". Abort multipart work on cancellation and settle network operations;
clean only the exact owned attempt's output/versions, never originals or another
ready package. A lost acknowledgement must recover the exact receipt or refuse
ambiguity, never blindly overwrite. Request cancellation does not erase a prior
committed operation. Retain the small export manifest, package hash and operation
audit under their approved record policy after the ZIP expires. Prefer mediated
downloads with current request-level authorization, accounting for their VPS
bandwidth. An approved direct grant (propose 60-second validity) has a revocation
window and an in-progress transfer may outlive it; it is not instant retraction.
Delivery already made cannot be recalled or made unsavable.

**Current monthly estimate — November 22, no reserves or contingency.** These
are estimated new B2 storage charges, separate from the VPS and database bills
already paid. Use the [new calculation](../../../../../docs/output/.tmp/raw-email-operating-choices-2026-11-21/incremental-monthly-estimate-2026-11-22.json),
[CSV](../../../../../docs/output/.tmp/raw-email-operating-choices-2026-11-21/incremental-monthly-estimate-2026-11-22.csv)
and [arithmetic source](../../../../../docs/output/.tmp/raw-email-operating-choices-2026-11-21/incremental-monthly-estimate-2026-11-22.py)
in place of the earlier combined platform/reserve totals.

| Retained routine Cases | Working files | Recovery files and database-export history | New B2 storage per 30 days, before unused free storage | If 10 GB is unused in each account |
| --- | ---: | ---: | ---: | ---: |
| 100 | $0.11 | $0.16 | **$0.27** | $0.13 |
| 400 | $0.45 | $0.59 | **$1.04** | $0.90 |
| 1,400 | $1.58 | $2.03 | **$3.61** | $3.47 |
| 5,400 | $6.10 | $8.00 | **$14.10** | $13.96 |

The inputs retain 155 MiB per routine Case and a recovery copy, but remove the
extra 10% sizing margin. Database-export history uses the proposed 14 daily and
12 monthly points at their historical sizes, sharing coincident objects. The
figures are year-end resident-volume run rates, calculated before rounding;
actual billing follows byte-hours. No server/processing placeholder, 25% uplift,
minimum rounded budget, disaster allowance or assumed three-attempt archive
charge is added. Real backups remain data, not a cash reserve. The linked
[Mail breakdown](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#incoming-original-operating-choices-november-21)
owns the unit prices, snapshot arithmetic, metered extras and source citations.

Keep existing VPS/Neon invoices separate. Count only additional export traffic,
compute, catalogue storage or host overages; do not label them all free or charge
the whole existing bill again. Audit logs, quarantine and temporary packages
remain protected and are charged by their actual bytes/time. On-demand archives
have no flat monthly fee in this estimate; pay for actual generation, transfers
and retries rather than an automatic reserve. Free-storage and transfer
allowances must still be available, not credited twice.

This table prices a prospective whole-Case B2 inventory, not the current mixed
estate or approval to move S3 tax originals. Incoming-email-only validation
contains fewer artifact classes; only stored bytes create B2 storage charges.
Current tax custody and all existing invoices stay separate. No compression
saving, provider purchase, retention approval or tested host capacity follows.
Earlier full-platform and archive stress models are retained as dated evidence;
their padded totals are superseded for the current monthly estimate.

**Owner choices before live storage or the one-reply pilot:**

- Accept or reject the B2/provider-managed-key and shared-provider-outage model;
  select approved primary/recovery account and location profiles. Tax-original
  migration is not included.
- Approve a measured recovery loss/lag and restore objective, the independent
  Case/database catalogue recovery method, and failure escalation/pause/resume
  rules. Native replication does not establish a 15-minute guarantee.
- Name the accountable Operations Admin and Tax Practice/ERO/legal reviewers;
  approve record-class triggers/deadlines, holds and supervised disposal. There
  is no blanket email TTL, approved automatic deletion or final rejected-mail
  schedule. Required receipts/provenance and recovery copies follow the record.
- Identify named mailbox operators and original-export custodians. Status,
  capture retry, retained-original verification, export and hold/disposal powers
  remain distinct. UI approval or an Admin title is not a custody grant.
- Approve the proposed capture/retry and first-pilot archive limits, separate
  archive execution/ephemeral-output profile and measured host headroom before
  runtime integration. Persistent budgets, current permissions and expiry remain
  guards. Archive retries and temporary expiry never extend live-email admission.
- Approve the export manifest scope, off-season request/reuse policy and exact
  retention treatment of any uniquely held package. Individual downloads and
  the broader B2 policy remain separate readiness/approval decisions.

A future authorized batch can validate the B2 adapter and exact recovery first,
then rehearse schema/restricted grants and the one-message operator. This
reference change applies or activates none of them. Tax-vault migration, archive
replacement/deletion, automatic outgoing raw EML acquisition and broader import
remain separate. Live import and both shared alerts remain off.

#### Current local implementation

`packages/case-mailbox` owns the Node importer, capture, source state, Lark,
MIME inspection, delivered-reference lookup and private raw custody. The three
Web mail-import paths retain `server-only` reexports; canonical Auth/Drizzle
schemas stay in Web. No scheduler or browser route activates import. This is
separate from notification migration `0020`. A bounded read-only capture is matched to
one accepted Case delivery through trusted RFC reply references and verified
direct-sender evidence. Subject text, a provider request ID and a MIME From
field alone grant no Case access. Current verified email, participant revision,
Case state and reference expiry are checked before the message and provenance
commit together. Attachments and uncertain matches are retained for review,
without document acceptance or outbound mail.

The configured opaque mailbox/folder is independent of each capture. A required
source guard checks the current scope, IMAP epoch, positive fencing generation
and lease expiry in a short transaction before raw preservation, again before
any replay/review/write, and before completion after lock waits. Lock order is
mailbox advisory lock, lease, user, then Case. Completion reuses those locks and
uses the current database clock. Custody, MIME inspection and provider acquisition
run outside database transactions. The local reference-index read for provider
proof runs on the same native transaction connection under the existing mailbox
fence. Evidence callbacks have a 10-second deadline and propagate cancellation;
callback query access closes on settlement or cancellation, and already-submitted
queries settle before the host can release that connection. Stop/abort is rechecked around source admission and
before writes/completion, so late evidence and cancelled lock waits cannot
commit a Case message. All outcomes require final admission.

`email-mailbox-state.ts` supplies the actual durable source adapter. Its
unregistered `tax_filing_case_email_mailbox` schema defaults disabled and requires
an operator-provided epoch and starting UID. Runtime roles cannot create,
enable or reset a source. New claims increment the fencing generation; renew,
release, park and full-tuple checkpoint updates check the exact owner. A cursor
can advance only for a matching committed import/review/duplicate receipt under
current authority, and cannot cross an unresolved pending UID in the same
mailbox/folder/epoch. State connections are short-lived; source admission uses
the Case transaction. Epoch changes and oversized captures park without skipping
mail or silently resetting progress.

The isolated worker `case-mailbox.ts` coordinator loads progress once, probes
before opening the database, and processes at most 25 captured UIDs. Empty
probes use memory only; an empty-range ceiling is a scheduling hint, never a
saved disposition. Interrupted reads retain the last committed cursor; lost
acknowledgments reload it safely. Stop aborts the active read, settles pending
acknowledgments and closes the supplied mailbox. A waiting-reference result keeps
the cursor unchanged, releases its lease and exposes only numeric retry/deadline
hints. The coordinator has no timer, credentials, environment fallback or live
supervisor assembly, and imports no Web/Auth source. `createCaseMailboxImportPipeline` explicitly composes the real
adapters with supplied, separately restricted ingress connections. Disabled
construction performs no I/O. Worker main/settings do not call it. Both image
builds and CI build the Node package before its consumers.

The Lark adapter fixes `imap.larksuite.com:993`, strict certificate/hostname
verification and the dedicated `taxfilings@jambofinance.com` address. It uses
ImapFlow read-only INBOX locks and `BODY.PEEK[]`, never SMTP or mailbox mutations.
Each search covers at most 4,096 UIDs and returns at most 25; its upper fence is
searched-through, which may be below captured UIDNEXT minus one. Actual literal
bytes enforce the 1 MiB limit; RFC822.SIZE is diagnostic. Search failures retry;
changed epochs and oversized mail park without advancing past it.

MailParser enforces bounded headers/parts and decodes actual plain text without
HTML conversion. Attachments, embedded/automatic/forwarded or malformed mail
remain review-only. The sender port requires independent receiver facts bound
to the exact mailbox/epoch/UID/raw SHA-256 and a reviewed profile. Incoming
Authentication-Results and From text cannot create those facts. The reference
port accepts the existing delivered-MIME RFC evidence or the distinct
`zeptomail-api-rfc` proof, whose profile, full Mail Agent, From, actual RFC
Message-ID and provider receipt must match the configured producer and exact
accepted delivery/recipient/expiry. API proof contains no invented MIME hash or
custody fields. Provider receiving-server acceptance does not attest inbox
placement. Invalid, mixed-invalid or ambiguous proofs cannot auto-file; only a
genuine missing mapping can enter the bounded pending path. Incoming receiver
facts remain a separate live admission requirement.

Private custody uses the maintained S3/KMS clients, explicit Region/account/key
and a private versioned bucket. It verifies versioning, all public-access blocks,
BucketOwnerEnforced and the expected customer-managed symmetric KMS key.
Conditional SHA-256-addressed writes preserve the exact `.eml`; reads verify its
pinned version, bounded bytes, metadata and SHA-256. The existing Case ledger
supplies canonical receipts, so a newer version never replaces an earlier pin.
Unbound history, delete markers and uncertain writes get bounded recovery or
refusal. There are no delete, hold/retention mutation, public URL, attachment
promotion or archive APIs. Archives remain separate future work.

Use `pnpm test cases notifications` for the existing native import section.
Live import acceptance remains pending: owner-side runtime credential integration,
verified receiver-boundary facts, actual outbound RFC reference recording and
private store/key readiness; registration of the import/lease/pending schema and
restricted ingress grants; initial epoch/backfill and retry-policy decisions;
inbound worker/scheduler integration and owner-approved activation. `accounts@` remains outside import
scope; General Support's `support@` remains separate. Creating a dedicated
mailbox does not activate polling or alter Reply-To. The
[original design and dated evidence](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/validator.md#local-case-reply-slice)
remain linked; this section owns the current implementation contract.

### Early replies and provider reference proof

An email can arrive before the outbound collector records its RFC reference.
With an explicitly supplied `referenceWait` policy, a verified direct plain-text
reply with one syntactically valid parent is preserved privately and entered in
`tax_filing_case_email_pending_reference`, separate from the append-only terminal
ledger. Missing evidence grants no Case association or message write. The first
observation freezes original source/custody pins, deadline, maximum attempts and
retry delay; a restart or changed caller policy cannot extend those limits.
`createCaseMailboxImportPipeline` rejects provider-reference configuration
without this explicit policy before reading adapter settings. No live retry
values or inbound scheduling are selected by these synthetic checks.

The next eligible attempt rechecks the source lease, sender, delivery receipt,
exact expiry, verified email generation, membership revision and Case state on
current locked rows. Invalid/ambiguous/expired/revoked evidence is review-only.
A successful retry appends one message and provenance atomically; concurrent
attempts and rollback retain the original custody receipt. Accepted outgoing
mail is never resent by this mechanism.

If an earlier pending UID disappears from Lark, later receipts still cannot
advance over it. An exhausted item receives its own restricted review under
current source authority using its retained pins, without assigning a Case or
fetching external evidence; at most25 earlier items are resolved per call.
Copies cannot borrow another source's receipt or poison an admitted original.
Changed bytes for one UID get distinct review receipts and resolve its pending
item as a UID conflict. The original-byte replay retains its own review receipt.
The terminal ledger is not rewritten.

The native host must supply `CaseMailboxTransaction.query` from the **same pg
client** as its Drizzle transaction. `references.lookupInTransaction` performs
bounded local index SELECTs only; no provider call, independent transaction or
borrowed pool client is permitted. Both reference publishers and the importer
serialize on the existing `case-email:<mailbox>` advisory lock before lease and
resource locks. The pending table remains an unregistered schema export; fixture
grants exercise only owned disposable databases and do not authorize runtime
registration or wider credentials.

**November 20 provider and early-reply checks.** The existing
`pnpm test cases notifications` menu passed69/69 checks with fake mail and an
owned, network-disabled PostgreSQL18.6 fixture. The new cases cover profile/
Agent/From/RFC proof refusal, mixed evidence ambiguity, same-native-connection
lookup, sealed callback access after success and cancellation, in-flight query
drain, missing-reference rollback and concurrent recovery, immutable budgets,
receipt/expiry/membership changes during actual Case lock waits, copied and
conflicting raw bytes, and a vanished earlier UID blocking later checkpoints.
Case/worker private compiles, the focused pending-schema typecheck and seven-file
lint passed. Initial failures from unavailable Mac shared memory and two stale/
invalid fake fixtures are retained in the
[dated receipt](../../../../../docs/output/.tmp/case-reference-domain-dbjn4z1h/verification.json).
The PostgreSQL fixture exercised restricted roles; no real database, grants,
provider, credentials or mailbox changed. These background checks do not measure
hosted browser p95, demonstrate inbox placement or authorize live import.

**Earlier November 20 state checks.** The existing `cases notifications` menu
passed 32 named checks; its native import section now uses the actual source
adapter and worker coordinator. Restricted PostgreSQL 18.6 tests cover competing
claims, renewal/expiry, exact-owner control, committed receipt requirements,
restart/lost acknowledgments, epoch/oversize parking, retry and abort/close.
Forty empty probes around one real synthetic Case import used zero state SQL
and left zero cursor/importer sessions. The earlier sender, two-Case matching,
revocation, atomicity, exact raw restoration and fencing checks remain.
Private Mail/worker builds, four-file Case types, scoped lint and syntax passed;
no full Web build or hosted browser/Neon performance is claimed.
[State-only source and cleanup](../../../../../docs/output/.tmp/case-mailbox-state-ab3xwzzh/verification.json)
and the [earlier fencing-only receipt](../../../../../docs/output/.tmp/case-import-fencing-jg6xbkfw/verification.json)
retain the separate source pins, corrections and unique evidence.
The original held send was not replayed; no real mailbox, credentials, retained
database, migration, routing, flags, live send, push or deployment changed.

**November 20 adapter checks.** The same `cases notifications` menu passes
61/61 checks on disposable PostgreSQL 18.6. Real ImapFlow against loopback TLS
covers certificates, read-only commands, search fences, exact literals, epoch/
oversize parking and abort. Maintained MailParser and real S3/KMS SDK clients
with synthetic HTTP responses cover sender/reference refusal, MIME bounds,
conditional concurrent/uncertain writes, pinned-version restoration and stream
cleanup. Native Case tests retain permission, revocation, lease, final-admission
and rollback coverage, add exact counters above JavaScript's safe integer, and
check cancellation during evidence and user/Case lock waits. The package,
full worker, production Web build and 14-file scoped lint pass in a private
source copy. These background/induced-wait checks do not measure browser p95 or
Neon scale-to-zero. The
[adapter receipt and cleanup](../../../../../docs/output/.tmp/case-mailbox-adapters-3z7c5yi0/verification.json)
retains exact inputs and the corrected first attempts. No live connection or
sender-boundary acceptance is implied; live import and shared notices remain off.

**November 20 private credential and live connection check.** The owner entered
the password privately; only `apps/worker/.env.development.local` remains on the
Mac, owner-readable with mode `0600` and excluded from Git/Docker. Its
`CASE_LARK_IMAP_PASSWORD_BASE64` key was preparation/probe-only at that check.
One standalone native IMAP check passed verified TLS 1.2,
authentication, read-only INBOX `EXAMINE`, `STATUS` and logout for
`taxfilings@jambofinance.com`; no search, fetch, mutation, database or sender ran.
This proves connectivity, not receiver trust or automatic import readiness.
[Sanitized result and correction](../../../../../docs/output/.tmp/case-lark-connection-f9zer8wh/verification.json).
The unnecessary identical local production copy was removed at the owner's
request; entry/probe helpers use development only. Production belongs in the
existing owner-controlled `/etc/jambo-finance/runtime/worker.env` workflow, not
another local production file. At that checkpoint the validator rejected Lark
keys; the subsequent supported-key batch below owns the corrected contract.
Follow the
[existing protected runtime flow](../../../../../scripts/ci/README.md#owner-controlled-application-settings);
no server edit, restart, import activation, push or deployment occurred.

**Optional Lark credential configuration.** The supported worker-only key is
`CASE_LARK_IMAP_PASSWORD_BASE64`. Absence preserves older saved releases;
an explicitly empty value is invalid. `readCaseLarkImapPassword` in the existing
Lark module requires canonical standard base64 (at most 16,384 characters),
exact UTF-8 and the adapter's unchanged nonempty/4,096 UTF-16-unit/no-NUL-CR-LF
password bounds. Literal whitespace and a leading BOM are preserved. Raw
`CASE_LARK_IMAP_PASSWORD` is rejected rather than used as a fallback. Errors
contain no values; encoding is not encryption.

Worker settings validate and discard this optional password without returning
it or creating a mailbox client. The silent `case-mailbox-config` capability
requires the reviewed reader and a valid present key, with no Staff flag,
socket, database or provider access. Ordinary worker settings must still validate.
The key grants no import authority and
introduces no enable flag. Monorepo owns the exact worker-only file allowlist,
compatible-image preflight and matching saved-release/rollback behavior.
Use `pnpm test worker settings` for the existing named configuration checks.
Source validation is separate from installing a reviewed helper/image on the
VPS; follow Monorepo's owner-only order before private server entry. Keep the
already prepared Guided Intake helper packet unchanged. No local production
secret copy, live import or service restart belongs to credential preparation.

November 20 local verification passed four named worker-settings tests, including
11 silent capability scenarios with network access blocked; three private package
compiles and four-file scoped Node lint passed. Monorepo verified 90 runtime/
rollback checks, 20 named-menu checks and 32 native Linux installer checks.
[Case inputs and cleanup](../../../../../docs/output/.tmp/case-lark-credential-contract-fnc4acvu/verification.json)
and the [combined helper receipt](../../../../../docs/output/.tmp/lark-credential-runtime-2f9dbhml/verification.json)
retain exact pins and source corrections. The owner confirmed the original
`799352b9…` helper, then the Guided `179f9df6…` and distinct Lark `420b752f…`
installations with archive/final checksums and protected backups. The Lark backup
is `lark-credential.w4LyWAMj`; the receipt preserves its full path and reported
output. The owner passed the protected worker-file metadata/no-key check, then
reported saving the credential in the existing VPS `worker.env`. The owner then
reported post-save PASS for protected-file metadata, exactly one encoded key,
absence of the raw key and canonical Base64. The matching worker's exact decoder
check remains a later release gate. The owner clarified that the VPS
file already held the other worker settings; the Mac development file was private
credential preparation, not a separate production configuration. The value-free
post-save command passed syntax and 14 synthetic content cases; its receipt
preserves the exact command and explicit-stop correction. It checks metadata,
one encoded entry and canonical Base64, not complete worker-file grammar,
password bounds or Lark authentication. Credential storage preparation is complete
from owner-supplied evidence; activation remains separate. No agent server access,
service restart, import activation or deployment occurred.

**Owner-run VPS connection check — prepared, not executed.** Monorepo owns the
matching worker-image metadata/capability check; an installed helper and saved
key do not establish that the running image contains the new decoder mode.
Case's public one-shot packet lives under the existing
[connection receipt](../../../../../docs/output/.tmp/case-lark-connection-f9zer8wh/verification.json)
in `owner-vps/`. It contains only a Python script and checksum manifest, with no
credential. The existing connection protocol core is unchanged; the fixed-path
reader accepts the other settings in the protected VPS worker file without
exporting them. It checks the canonical key and password bounds, then permits
only TLS authentication, read-only INBOX `EXAMINE`, `STATUS` and logout; no search,
fetch, import, database or sending code runs. Python's
[IMAP](https://docs.python.org/3/library/imaplib.html) and
[TLS](https://docs.python.org/3/library/ssl.html#ssl.create_default_context)
contracts require the explicit verified context; TLS key logging is disabled.

Independent source review, 69 synthetic reader/lock/redaction/deadline checks
and three reused native loopback TLS scenarios passed. The receipt qualifies
the modeled Mac ancestor/UID metadata and untested DNS/outer watchdog. Fixtures
were removed. Only the owner may transfer the public packet, verify its hashes
and run a fixed system Python with `-I -B`, a minimal environment and the outer
GNU timeout (60 seconds, five-second kill grace). Actual VPS execution remains
pending; no worker restart or live import follows from this probe.

The owner subsequently reported image `77561c66…`, revision `e97cd928…` and
Python 3.12.3. The image matches the earlier accepted release receipt; that Git
checkpoint lacks the new mode, settings call and mailbox module. This establishes
a released-source mismatch, not inspection of actual image contents. No reviewed
matching image or actual capability PASS is established. Monorepo retains that
gate; the independently approved standalone owner connection check can proceed.

`pnpm test cases conversation-host --preview` describes the bounded
composition without starting it; `--run` is the explicit disposable native
Account/Staff/Case host with a fake mail sender. It does not read private environment files
or connect to retained databases. Its factor evidence is seeded and does not
prove a physical authentication ceremony. Exact current checks belong to the
execution board and dated Case receipt.

### Shared mailbox alert for new Case support

With `CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true`, the first newly saved portal
client message queues one alert per case to `support@jambofinance.com` in the
same transaction as the message and audit. Draft creation, Staff messages
and exact retries generate no alert. Existing history has no reliable
client-versus-Staff provenance. The first new client message after activation
can alert on an existing case, with no historical replay.

The worker checks the case and triggering message IDs before building the
localized Staff Workspace link. The alert carries an opaque reference and link.
The link requires the recipient's current Jambo Finance sign-in and Case access.
The first author's current case email preference selects English or Tanzanian
Swahili, with English fallback. Client copies keep their own delivery state.
For shared alerts, the sender is also `support@jambofinance.com`. Case and
General Support use distinct templates and protected links. Commit `4182e63`
was verified from a synthetic Case message through ZeptoMail to the shared
Lark inbox. Browser-triggered verification remains pending.
[Isolated delivery receipt](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#isolated-shared-alerts-november-15).

[Migration 0018](../../../migrations/0018_case_support_queue_notice.sql) adds
the Case notice after the two-queue bridge. Verify the matching worker and
feedback path before enabling the Web-only flag. Leave both shared alert
producers off for the release rehearsal. Keep the Case flag off during
rollback and account for queued or held notices before reverting to an older worker. The existing `pnpm test cases
notifications` section uses an owned PostgreSQL fixture and fake transport.

### Staff assignment and client-reply alerts

`staff-notices.ts` records two Case-owned events in the existing assignment or
message transaction: one notice for a confirmed conversation grant, including
founder self-assignment, and one per eligible conversation assignee for a new
client message. Primary and escalation grants are eligible; preparation or
General Support access alone is insufficient. Exact request retries create no
new notice. A failed notice/job/wake write rolls the source operation back.

`tax_filing_case_staff_notice` retains the exact grant, Case staff revision and
Workspace membership revision. The source is the grant UUID or client-message
UUID; unique kind/source/recipient prevents duplicate alerts. The existing
`application-staff-notice` worker uses a new explicit `tax-filing-case` scope;
General Support and device-test delivery identities stay unchanged. Jobs contain
only a delivery UUID. Generic emails omit client names, message text and tax data,
and open the locale-scoped protected Case conversation. EN/SW content uses the
existing mail template; staff email currently falls back to English because no
staff email-language preference is stored. Native Swahili acceptance is pending.

Dispatch independently rechecks the exact unrevoked grant, active Case handling
eligibility, exact active Workspace generation, retained source audit and current
verified email, including immediately after rendering. Regrant/reactivation does
not revive an old notice. Uncertain provider acceptance is held for review rather
than automatically resent. Staff's separate Next actions section consumes a
Case-owned read port under current native session, membership and Case eligibility
locks; returned grants stay locked through its final session check. Foreign or
stale cursors are denied. Opening a notice performs ordinary Case authorization.

Keep `CASE_STAFF_NOTICES_ENABLED` off until activation is approved. It controls
the domain notice producer/read; `STAFF_NOTICE_DELIVERY_ENABLED` independently
controls email intents. Feature-off reads return an authorized empty page before
touching the new table. No Case browser-push integration is included. Test these
flags only inside the disposable fixture for this batch.

The prepared `0020_tax_filing_case_staff_notices` migration follows
Account's frozen `0019`. It adds only this notice table, its constraints/indexes
and the portable `notice_scope` column/check; existing delivery rows default to
`general-support`. The [migration guide](../../../migrations/README.md#case-assignment-and-client-reply-notices)
owns registration, disposable upgrade commands and the later activation order.
Use the registered migration chain; do not replay historical
CREATE statements from drafts or edit earlier migration bytes.

The pure `scripts/case-notification-permissions.mjs` supplement requires explicit
`{ staffNotices: true }` for the named Web and worker profiles. Compose it with
the existing Auth and General mail grants; it is not a standalone role profile.
Options must be plain objects containing only a boolean `staffNotices`; getters
are rejected without evaluation. Named-column grants allow the app's generated
DEFAULT inserts and deny unreviewed future columns. Operator replay authority
is unchanged. Inspect effective privileges, including inherited rights, before
any separately approved real grant.

**November 18 migration rehearsal.** The actual registered migrator upgraded a
populated disposable PostgreSQL 18 database. Injected failure rolled back cleanly,
rerunning the migration was a no-op, and prior Intake answers, pending/held mail,
device-test deliveries and jobs stayed unchanged. The actual restricted Web
queue and worker produced one fake acceptance, deduplicated exact retries and
skipped a client-reply notice after its grant was revoked. Both the migration
upgrade and historical worker rollback passed; the existing Case notification
section passed 31 checks, including strict grant previews and future-column
denials. The composed recheck used General Support's committed `bd61a4b` queue.
[Exact candidate, checks and source-integration status](../../../../../docs/output/.tmp/case-notice-migration.2g6n2vbc/verification.json)
are separate from the earlier source-schema evidence below. Owned database
fixtures, container and volume were removed. Monorepo integrated the reviewed source after Journey released the shared
inputs. [Materialized hashes and preserved inputs](../../../../../docs/output/.tmp/case-notice-migration.2g6n2vbc/materialization.json)
confirm that `0019`, the Intake fixture, Auth runtime profile, Mail source and
Git index stayed unchanged. The added Case test blocks match the rehearsed
candidate exactly while preserving other working changes. No retained
database, real grants, flags, live mail, push or deployment changed. These local
checks do not establish browser/Neon p95 or real inbox delivery.

**November 18 verification.** `pnpm test cases notifications` passed 29 checks,
including assignment/client-reply intent, exact retry, queue/wake rollback,
restricted fake delivery, stale recipient generations, native session loss and
both grant-read/revocation orderings. `cases staff-writes` passed 29 and
`cases client-writes` passed 25. Mail/worker builds and their 33/34 checks passed.
Staff's 148 focused checks and General's 57 compatibility checks passed. The two
existing migration sections passed while preserving the exact registered prefix
and rehearsing only the additive scope before current-worker use. A concurrent
Intake migration suffix was preserved, not adopted into this historical test.

Staff's six fake-response browser profiles passed 120 warm Refresh attempts with
zero failures and worst p95 81.7 ms. EN/SW links and 320/768/390/1440px layouts,
both themes, concealment, fresh admission and stale-session results were checked.
Those timings establish interface behavior with a fixed fake response, not
native API or Neon p95; hosted sub-two-second acceptance remains unverified.
Native Swahili acceptance and real inbox delivery remain separate.

[Source pins, exact checks and cleanup](../../../../../docs/output/.tmp/case-staff-notices-2026-11-18/receipt.json)
link the existing Staff browser receipt. Owned private fixtures closed; owner
preview :59058, ngrok, held recovery and other owners' source remain. The consumed
duplicate generated SQL and empty successful check logs were removed after
verification. The separately isolated prerequisite was then committed locally
as `626ce4f`; its [exact candidate receipt](../../../../../docs/output/.tmp/case-notice-commit-2026-11-18/commit-receipt.json)
owns its different scope and counts. Staff's interface follows separately and
other owners' working changes remain. No retained database, permissions, live
mail, push or deployment changed in this batch.

## Verification

From the repository root with existing workspace dependencies:

```sh
pnpm test staff case-list
pnpm test staff case-detail
pnpm test account case-conversation
pnpm test cases http
pnpm test cases conversation-facade
pnpm test cases staff-route
pnpm test cases account-route
pnpm test cases browser-quiet-refresh
```

The page suites check UI behavior. `cases http` checks request admission and
handler behavior with synthetic dependencies. The three native sections need
existing disposable PostgreSQL tools. They retain separate socket fixtures and
verify the facade and mounted Staff/Account APIs with actual services, native
cookies, seeded factor evidence and restricted logins. Race checks observe
independent connections and PostgreSQL lock waits. The mounted Staff read
checks verify one native session lookup and transaction, and expiry at both
read checkpoints. The incremental read combines the active assignment with
the bounded message page, and verifies the session after the Case lock and
again before returning that page.

The November 24 selected-package read reuses the existing native session
read guard. It checks the current session before membership admission, after
membership and Case waits, and jointly with the exact Case/review-grant predicate
before returning the selected immutable package. The list path, grants, saved
version/receipt checks and write services keep their existing behavior. An Admin
title grants no additional review, original-download or signing authority.
The existing `account intake-submissions` native section owns selected-package,
current membership/grant and lock-wait coverage. `cases http` owns validated
conversation dispatch and tracing behavior. The combined private proof passed
Case HTTP49, Account selected-package5, Staff112 and Auth resource-policy61 checks.
Tracing passed five checks with its unchanged optional native case skipped. Full
strict Web types, lint, syntax and the selected English review also passed.
The [checked source and results](../../../../../docs/output/.tmp/staff-repair-2026-11-24/case-read/verification.json)
retain the initial type-generation and mounted-fixture failures and corrections.
These are local service/handler checks; browser p95 and speedup remain unverified.

The November 24 query-reuse changes keep Client conversation
reads recipient-filtered. Admitted internal reads reuse the existing bounded
message/delivery projection and the guarded inline team formatter, preserving
full text, pagination, roster bounds and independent reply permissions. Selected
Intake combines the exact-one grant test with its immutable package query. Only
a positive active/warning acquisition proof may be used at callback entry before
any wait; all later native-clock checks remain fresh and unconditional. The
exported multi-case grant assertion, list and spouse consumers stay unchanged.
The existing Support team and Notifications sections own the added query/DTO
checks. Account owns selected-package cases; Auth and General own their existing
resource-policy and signed-in compatibility checks. Private validation passed:
Support team 29, Notifications 69, conversation facade 26, Staff route 12 and
Account 5, with strict types and scoped lint. The initial Notifications 54/9
compiled-output failure and corrected pass are retained in the
[batch receipt](../../../../../docs/output/.tmp/staff-repair-2026-11-24/query-reuse/check/private-final-results.json).
The preceding November 24 query-reuse cohort reached readiness in 80/80 samples with
zero failed rows, 20 per flow/viewport cell. All four p95 values missed the
strict two-second target: Intake desktop 2.236s and phone viewport 2.198s;
Conversation desktop 2.066s and phone viewport 2.020s. The
[native result](../../../../../docs/output/.tmp/staff-repair-2026-11-24/query-reuse/native-final-verification.json)
retains the raw rows, preserved package and cleanup. The observer was corrected
before the first sample to use the visible current detail; both earlier
zero-row setup failures remain separate. All six Intake or seven Conversation
browser calls, including viewport work, stay in the full clock. This is the
current English/light direct native profile, not a matched causal speedup,
physical-phone or hidden-return claim. Correctness passed; performance missed.
Changes remain uncommitted.

The backend read-batching implementation keeps the user lock in its own statement,
then orders exact native-session and policy acquisition. Session expiry and
factor proof come from the actual locked native row. Selected Intake uses the
owning typed resource-lock executor, preserving domain-denial order, mapped rows
and fresh post-lock native checks; grant/package and final checks remain separate.
Conversation accepts a positive proof only at the immediate checkpoint through
a transparent server bridge. The membership-wait incremental wrapper retains a
fresh check, as do custom ports and all later checkpoints. Existing named suites
own these boundaries. Private checks passed Auth 61, Staff route 12, Account 5,
Support team 29, Notifications 69, conversation facade 26, HTTP 49, Staff 112
and General Support 53. Trace checks passed five with one unchanged optional
skip; strict types, lint and syntax passed. The
[batch receipt](../../../../../docs/output/.tmp/staff-repair-2026-11-24/read-batching/check/private-final-results.json)
retains all failures and corrections. The complete corrected-preparation cohort reached readiness in 80/80 samples,
20 per flow/viewport cell, with zero failed rows. All four p95 targets passed:
Intake desktop 1.659s and phone viewport 1.491s; Conversation desktop 1.609s
and phone viewport 1.612s. The
[native verification](../../../../../docs/output/.tmp/staff-repair-2026-11-24/read-batching/native-final-verification.json)
retains the raw data, source/package preservation and cleanup. An earlier
incomplete attempt with three ready samples and one entry-navigation failure
remains separate; no row was replaced. Entry preparation was strengthened before
the complete cohort, outside the unchanged six/seven-call full-clock endpoint.
This is the current English/light warm direct-open profile with emulated phone
viewports, not physical-phone, hidden-return, cold-login or isolated speedup
proof. The preceding 80-sample miss above remains historical evidence.

The Staff refresh pilot uses Chromium and disposable PostgreSQL. It opens one
synthetic Staff conversation and measures ten committed client replies. It
checks the draft, caret, focus and history anchor, then tests real tab hiding,
the Staff lock and grant revocation. An empty page leaves session activity
unchanged. The one-to-two-second interval applies only to this fixture. See the
[execution board](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#proposed-conversation-refresh-sequence--november-12)
for the measured results and Neon scale-to-zero comparison.

The Staff detail tests simulate the 15-second deadline while awaiting headers
and reading the response body. They check that caller cancellation stays
distinct and that an explicit retry after an unconfirmed assignment sends the
original request bytes.
See [browser checks](../../../tests/browser/README.md) for section names and
[database suites](../../../tests/database/README.md) for exact isolation and effects.
The current [connected runner](../../../tests/browser/README.md#connected-native-auth-and-cases) supports
owned disposable PostgreSQL and explicit reviewed development-Neon modes. It captures
mail and authenticates through native forms/cookies; its selector is only a test
input hint. Never run empty-baseline modes against retained manual demo records.

The retired local 0007 launcher/fixture is not a current command; its guards and
useful service/transaction assertions remain in maintained tests and dated evidence.
Historical browser acceptance included 1280px desktop; an attempted narrow override
did not take effect, so that run supplies no 320px claim. Exact screenshots/source
hashes/results remain in the preserved handoff and original guide baseline.

### Preparation pickup rehearsal

Run the local D-019 checks from the repository root with the installed
workspace dependencies and local PostgreSQL server tools:

```sh
GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED=false CASE_SUPPORT_QUEUE_NOTICE_ENABLED=false pnpm test cases preparation-pickup
```

The original November 16 model passed five rehearsal checks. The owning
section now mounts the actual preparation handler and service against the
existing native Staff guard and a disposable PostgreSQL fixture. Its ten
checks and the 29 Staff-write and 12 mounted Case-route checks passed.

The local pilot runs at `/staff/work/preparation` in a fresh loopback Next
development process with local Auth and `JAMBO_LOCAL_PREPARATION_ENABLED=true`.
It requires the private Case fixture Unix socket and both queue notice flags
off. Apply the [preparation SQL draft](../../../migrations/drafts/tax-filing-case-preparation.sql)
only to that fixture. The draft adds a scoped worker approval, case policy,
pickup history and action receipt. Preparation writes take one pilot-wide
transaction lock so competing cases cannot share the preparer's one slot.
The database also enforces one current hold or assignment per case and
worker. A command uses the viewer and native session that admitted the page.
A different viewer or replacement session is denied before the Case lookup.
Retries keep the original request ID, and the server rechecks current access
before commit. A failed audit insert rolls back the corresponding change.

The Approvals row is the in-app alert. Four hours of age adds a flag for the
designated Admin responsible for Operations on the next authorized read.
Explicit handoff changes the approver on that same row and keeps the 24-hour
deadline. A current Admin can pick up a ready case as a senior without a
separate preparer record in this synthetic pilot. Readiness, consent and the
one-case limit still apply. Preparation status and
conversation grants are independent. The pilot uses already-ready synthetic
cases and exposes no tax documents. Real preparer onboarding, case readiness,
document access, assignment turnover and outbound alerts remain separate.
[D-019 rules](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#preparation-pickup-and-approval).

The final pinned source passed 160 warm desktop Chrome samples, 20 per path
after three warmups. Queue open and tab return measured 189.2 and 75.9 ms
p95. The six actions measured 54.4–64.7 ms p95. Native credential sign-in
used synthetic factor evidence. The browser confirmed that a replacement
session defeats a stale click without writes, and that revocation conceals
the queue on tab return. Both notice switches stayed off, zero mail rows
were created, and the local app, fixture and browser closed.
[Timing samples](../../../../../docs/output/.tmp/case-d019-browser.GAyY6WIx/evidence.json) ·
[Exact source pin](../../../../../docs/output/.tmp/case-d019-browser.GAyY6WIx/source-pin.json).

The automatic Admin pickup follow-up passed 11 Case checks. In the connected
fixture, the Admin had no separate preparer record or named approver duty on
the case. The 20 warm queue opens and 20 pickups reached 224.2 and 84.1 ms
p95 with zero failures. The browser also confirmed the junior hold and the
named Admin's approval coverage. Both queue flags stayed off.
[Desktop and mobile captures](../../../../../docs/output/d019-preparation-pilot-2026-11-16/) ·
[Browser receipt](../../../../../docs/output/.tmp/case-d019-browser.GAyY6WIx/founder-browser-receipt.json).

The Preparation layout refinement passed 11 disposable Case checks and 61
Staff Workspace checks. The connected browser verified the approval and
backup projections independently and together, native session replacement,
revocation on tab return, and preservation of the original hold deadline on
backup handoff. The English and Swahili phone, tablet and desktop renders
use synthetic cases. Both languages also fit at 320 px after allowing long
action labels to wrap. The final 80 warm desktop Chrome samples had no
failures. Queue open reached 203.3 ms p95, direct pickup 54.9 ms, junior
request 54.2 ms and Admin approval 56.0 ms. These timings apply to the local
desktop profile. The isolated browser, app, database and temporary snapshot
were removed. No mail was queued. [Responsive captures](../../../../../docs/output/d019-preparation-responsive-2026-11-16/) ·
[Browser receipt](../../../../../docs/output/.tmp/case-d019-browser.GAyY6WIx/responsive-browser-receipt.json).

#### Admin preparation handoff

The existing loopback-only Preparation route shows assigned cases only to
an in-scope Admin, the named Operations Admin or the Admin responsible for
the case. Handoff is available during assigned Staff review and preparation
while readiness and consent are current. The QA queue has separate controls.
Join adds a named, in-scope Admin contributor without occupying
a preparation slot. Take over requires the Admin's current in-scope senior
approval and a free slot. Reassign belongs to the case's designated Operations
Admin and lists eligible preparers with capacity. A junior reassignment opens
a 24-hour request that reserves the junior's slot and keeps the original
preparer responsible. The designated Admin sees it in Requests for approval.
Decline, withdrawal and expiry release the junior's slot and leave the current
assignment in place. Assignments, contributors, and conversation access remain
independent.

A transfer names the exact previous assignment and is bound to the current
native session and recipient. A senior transfer or an approved junior transfer
ends the old assignment, makes the replacement current, and saves the action
receipt together. Approval rechecks the exact source assignment, the case stage,
consent and the junior's eligibility and capacity.
The former assignment stays in history and ceases to occupy the old preparer's
slot. The single-case and single-worker constraints guard both active pickup
and transfer. The named rehearsal covers access scope, role, stale targets,
concurrent transfers, replay, and audit rollback with both mail flags off.
[Connected synthetic browser receipt](../../../../../docs/output/.tmp/case-d019-browser.GAyY6WIx/ownership-browser-receipt.json).

## Dated decisions and verification

### November 7–8, 2026 · Schema and Case API foundation

Migration `0005` applied the earlier filing-request names. Migration `0006`
renamed the retained tables, columns, constraints and indexes to tax filing case
terms in place. The migrations preserve IDs, histories, revisions and grants.
The reviewed Case API commit `ae7bf22` follows Auth foundation `3852ac9` and
contains 46 scoped paths. The exact clean source passed 112 offline checks,
156 disposable PostgreSQL checks, lint, typecheck and the normal production
build. Those checks establish the foundation. [Exact source and historical build evidence](../../../../../docs/output/case-conversation-api-2026-11-08/clean-candidate.json).

### November 9, 2026 · Staff inbox and durable client replies

The Staff adapter reuses the admitted viewer, epoch and session controller in
checkpoint `45dc166`. The restricted browser/API role can read membership for
session policy while membership writes remain denied. The exact checkpoint
passed 90 inbox checks and ten connected disposable PostgreSQL checks, with
browser assignment, reply, removal and old-URL denial at 1280, 768 and 390 px.
Later `161ef1b` added own-client conversation, exact retry and atomic encrypted
delivery jobs. Its source checks include the normal production/worker builds,
57 focused, 38 portable and 41 disposable PostgreSQL checks. [Checkpoint evidence](../../../../../docs/output/case-conversation-inbox-implementation-2026-11-09/final-checks.json) · [Client-mail evidence](../../../../../docs/output/case-conversation-inbox-implementation-2026-11-09/client-mail-result.json).

### November 12, 2026 · Bounded conversation and recipient trace

The Case snapshot passed 105 focused checks and eight synthetic Chrome layouts
at 1440, 820, 390 and 320 px, including both message sides, keyboard history,
pagination and the short-height fallback. Composed native-session and physical
phone keyboard acceptance were still pending. A scoped development read found
six messages with the same founder as author and client. The author exclusion
produced zero delivery jobs. A separate verified client remains necessary to
establish real delivery. [Layout evidence](../../../../../docs/output/case-conversation-inbox-implementation-2026-11-09/walkthrough.md#november-12-bounded-case-layout) · [Provider and inbox evidence](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#read-only-trace-for-an-existing-case-reply).

### November 13, 2026 · Dashboard route and consolidated verification

`88d8838` moves client filing routes to Dashboard and retains the localized
legacy Account redirect. The Case mail renderer keeps its exact Account link
and the EN/SW rendered notices round-trip through the shared Mail validator.
The Case service, mounted-route and offline handler checks now share one test
file. The seven native sections keep distinct disposable fixtures. The eighth
section uses HTTP doubles and no PostgreSQL. Node 24.22.1 and PostgreSQL 18.6
passed all 218 checks on the isolated `88d8838` projection. The named HTTP
section passed all 48. The joined profile query is now checked separately from
the subsequent staff-row lock. The Mac's shared-memory limit blocked local
PostgreSQL startup, so the verified run used a network-disabled Linux container
and the existing private Unix socket.

Historical exact-source receipts, patches, captures and recovery materials
remain referenced evidence. The execution board records current decisions and
commit windows. [Case handoff](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).

### November 15, 2026 · Staff Case Desk with a full first page

`988a748` combines queue discovery and ordered Case locks. The next SQL
statement rechecks assignment using a fresh snapshot. Its mounted race test
proves a revocation during the lock wait returns a private 409 and the retry
finds an empty page. `139b801` overlaps protected queue and detail requests
and adopts their results under the exact current Staff admission. Exact tracked
`054aa65` passed 11 mounted Staff route, 38 inbox and 29 Support team tests.

Headless Chromium opened pinned Next.js 16.4.5 in development mode over
loopback with restricted access to disposable PostgreSQL 17.11. The fixture had
26 assigned cases, one unassigned control and 26 messages. Each profile used
three warm-ups and 20 timed opens and native tab returns, with HTTP cache off.
Each desktop response proved the first 25 case and message IDs in order.
Untimed cursor reads returned message 26 and only the remaining authorized
queue rows. Hidden tabs removed private content while retaining empty skeletons.
Narrow layouts issued zero queue calls and verified message continuation.

| Profile | Direct p50 / p95 / maximum | Tab return p50 / p95 / maximum |
| --- | --- | --- |
| Staff 1440 × 900, both panes | 1.423 / 2.136 / 2.146 s | 0.077 / 0.126 / 0.142 s |
| Admin 1440 × 900, both panes | 1.322 / 2.030 / 2.861 s | 0.056 / 0.114 / 0.141 s |
| Staff 393 × 852, thread | 1.160 / 1.406 / 1.522 s | 0.067 / 0.098 / 0.132 s |
| Admin 393 × 852, thread | 1.350 / 1.686 / 1.907 s | 0.058 / 0.086 / 0.090 s |

All listed samples passed browser and access assertions. An earlier desktop
cohort produced an Admin direct p95 of 3.143 s and stopped tab returns because
the probe counted decorative skeleton rows. On the corrected run the slow
Staff opens waited about 2 s to dispatch the first Case request. The Admin
tail similarly varied before dispatch. Staff received the startup trace. The
runs exercised the committed queue and access checks. The warm Ohio Neon result with a
one-thread, one-queue-row fixture was 1.902 s direct and 1.709 s on real return
at p95. [Prior Neon receipt](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#staff-case-real-tab-return-neon-2026-11-14).

Two private startup comparisons kept the same fixture and 20 attempts per
flow and desktop profile. Deferring reauthentication code gave 2.626 s Staff
and 2.405 s Admin direct p95, above the matching 2.136/2.030 s baseline. Moving
the existing skeleton to a leaf module reduced the encoded development Staff
layout chunk from 1,174,167 to 1,100,032 bytes. Against its separate baseline,
direct p95 changed from 2.099 to 1.451 s for Staff and 1.173 to 1.413 s for
Admin. Return p95 changed from 0.086 to 0.128 s and 0.080 to 0.106 s. All
browser attempts, 34 Staff Workspace checks and 78 Staff Case detail checks
passed on the skeleton candidate. The longest baseline downloads ended at the
shared Next development script. The reauthentication experiment stayed private.

At 03:08–03:14 Pacific, the shared Ohio branch supplied an isolated database
and restricted verified-TLS pool for each arm. Each arm used PostgreSQL 18.7,
the same synthetic 26-case/26-message fixture shape and the same cache-off
1440 × 900 Staff browser profile. The baseline was `054aa65`. The candidate
added only the skeleton extraction, the Frame import and the two named test
fixture updates. Its patch SHA-256 began `7e833bcfa24a`.

| Warm ordinary Staff on Ohio Neon | Baseline p50 / p95 / maximum | Skeleton split p50 / p95 / maximum |
| --- | --- | --- |
| Direct, thread | 2.412 / 3.066 / 3.167 s | 2.405 / 2.489 / 2.822 s |
| Direct, both panes | 2.413 / 3.066 / 3.167 s | 2.405 / 2.489 / 2.822 s |
| Real tab return, both panes | 1.670 / 1.697 / 1.860 s | 1.667 / 1.726 / 1.739 s |

Every row represents 20 timed attempts per arm and zero browser failures.
Timed responses matched the exact active Staff session and all 25 ordered
first-page rows. The 26th authorized Case and message returned through the
normal cursors. The unassigned Case stayed outside Staff's results. Each real
tab return required the private panes to disappear on hide and to reload
under fresh admission. The direct candidate met the three-second goal.
Direct remains above the project two-second target. First request dispatch
p95 stayed near 0.8 s while the direct thread handler changed from 2.304 to
1.658 s p95. The layout bytes show the module effect directly. The browser
timings include run-to-run variability in both handlers.

Staff released the narrow source window. The current working copy now uses the
Case skeleton module from the Staff pending-page shell and the live Inbox.
The composed Staff Workspace suite passed 52 checks, Case detail passed 80,
and Web TypeScript passed. The hosted timings apply to the isolated baseline
and candidate above. The integration follows the existing Staff checkpoint.

The Case app, browsers and both restricted/owner pools had closed by 03:14:38
Pacific, and the local synthetic manifests were removed. Monorepo received
the Account handoff. The matched Admin and narrow Ohio profiles remain open.
The shared branch owner retains responsibility for child branch and fixture
database removal after the remaining benchmark windows. The two Case arms
recorded zero mail jobs. The temporary app, dependency copy and mixed server
logs were removed after extracting the timed evidence. [Shared Neon window](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#application-performance-priority-work) · [Timed samples and source pins](../../../../../docs/output/.tmp/staff-case-representative.sPaNOagP/receipt.json).

### November 15, 2026 · Staff Case direct-open follow-up

Both arms pinned `5ebd823` and the existing Case skeleton split. The combined
change keeps the Staff eligibility rows in Case-before-General lock order
and reads them in one statement. The bounded thread read projects delivery
states for the 25 visible messages in the same statement. Message 26 remains
the paging sentinel. The final session check, per-client delivery mapping,
and separate fallback and polling paths use their existing contracts.

The matched Turbopack comparison used headless Chromium, cache disabled,
1440 × 900, and the same synthetic fixture shape on disposable Unix-socket
PostgreSQL 17.11. Each arm and flow had three warm-ups followed by 20 timed
attempts and zero failures. The separate delay diagnostic added 84 ms after
each successful SQL statement.

| Both-pane timing | Baseline p50 / p95 / maximum | Combined p50 / p95 / maximum |
| --- | --- | --- |
| Socket direct | 0.343 / 0.381 / 0.457 s | 0.355 / 0.393 / 0.515 s |
| Socket real return | 0.065 / 0.108 / 0.139 s | 0.060 / 0.096 / 0.102 s |
| Added delay direct | 1.928 / 2.053 / 2.179 s | 1.643 / 1.689 / 1.689 s |
| Added delay real return | 1.648 / 1.667 / 1.673 s | 1.465 / 1.501 / 1.503 s |

The trace counted 18 → 16 thread statements and 16 → 15 queue statements.
In the delayed direct cohort, the p95 to first dispatch was 0.324 → 0.216 s,
from dispatch to the later guarded response was 1.731 → 1.411 s, and from
that response to usable panes was 0.071 → 0.080 s. Browser startup varied
across runs. Webpack showed a roughly 0.27 s median gap between the last
script and dispatch. The comparable Turbopack gap was roughly 0.04 s. A
layout-effect kickoff was ruled out because development effect replay can
abort and duplicate the first read.

Native tests passed for Staff Workspace (47), mounted Staff Case routes (11),
and Case notifications (15), including the two eligibility revocations, the
ordered-lock wait, both expiry checkpoints, exact delivery states and the
continuation. TypeScript and scoped source lint passed. Narrow socket runs
had zero queue requests and reached the thread at 0.262 s direct and 0.060 s
on real return at p95, with 20 attempts and zero failures each. The app and
fixture sessions closed. [Local samples and source pins](../../../../../docs/output/.tmp/staff-case-direct-subtwo.Sd5H3TP4/receipt.json).

The warm Ohio Neon PostgreSQL 18.7 comparison ran baseline `0b0b4c2` with the
same skeleton and exact candidate `67c9fb3` in that order. Both used Next.js
development Turbopack without SQL tracing, separate TLS-verified restricted
pool connections, and the same headless 1440 × 900 profile with cache off.
The synthetic ordinary Staff fixture had 26 assigned cases, one unassigned
control, 26 messages and empty delivery history. Each flow used three warmups
and 20 timed attempts per build, with zero failures.

| Both panes ready on Ohio Neon | Baseline p50 / p95 / maximum | `67c9fb3` p50 / p95 / maximum |
| --- | --- | --- |
| Direct open | 1.786 / 1.954 / 1.970 s | 1.605 / 1.691 / 1.771 s |
| True tab return | 1.602 / 1.673 / 1.714 s | 1.427 / 1.446 / 1.471 s |

On the candidate, direct dispatch reached p95 at 186 ms and the thread and
queue requests took 1,424 and 1,341 ms at p95, respectively. On return those
figures were 0.7 ms, 1,378 ms and 1,294 ms. The thread response was last in
all 80 timed attempts. Re-exposure required a fresh authorized read after
the hidden tab cleared private content. Both builds returned the same ordered
first pages, one continuation row per pane and zero mail jobs.
[Hosted samples and cleanup receipt](../../../../../docs/output/.tmp/staff-case-hosted.fr0a54/hosted-receipt.json).

Source renames do not rerun those results or select a visual. Physical passkeys,
assistive technology, native language, live mail, real staff provisioning,
application shell/portal, whole-host memory and deployment remain separate checks.

# Tax Filing Case Support & Administration

Codex chat `01a1609a-22ff-7db1-92f5-34267909a435`. This is the maintained guide
for Case support UI, services, verification and dated Case decisions.

Scope: this is the **case-conversation** UI slice. Its assignment picker grants
support participation; it is not the preparation/reviewer work-assignment queue
or general customer/account/technical helpdesk. Compose its content within the
tax filing workspace and shared parent dashboard under the recorded module
contract; do not infer a standalone dashboard from this component's test host.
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
The mounted transports always supply the callback. Assignment/revocation also
check retained founder provenance in the transaction, including before a stale
lock-target snapshot can disclose a conflict. UI visibility is not authority.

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
Live Case inbox receipt, headers, the protected link and a reply reaching Lark
remain pending. [Case acceptance](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#case-notice-and-reply-to-lark).

Mail includes the full reply and a permission-checked link based on
`PUBLIC_APP_ORIGIN`, independent of the request's host. It keeps the
Account URL required by the delivery validator. That URL redirects to the same
Dashboard conversation on the moved build. Human email replies stay in Lark.
Migrations `0013` and `0014` register the preference and delivery changes.
The existing web, worker and operator roles consume scoped grants. The local
Case import slice has separate production requirements. Attachments, document
links, preparation, custody, export and signing retain their own permissions.
Whole-host normal RAM remains a measurement target.
[Case reply import](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/validator.md#local-case-reply-slice).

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

The schema change is a [migration draft](../../../migrations/drafts/case-support-queue-notice.sql).
Register it after the selected mail migration chain, verify the compatible
worker and feedback path, and expose the Web-only flag in release configuration
before activation. Keep the flag off during rollback and account for queued or
held notices before reverting to an older worker. The existing `pnpm test cases
notifications` section uses an owned PostgreSQL fixture and fake transport.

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
independent connections and PostgreSQL lock waits. The incremental read combines the active assignment with
the bounded message page, and verifies the session after the Case lock and
again before returning that page.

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

Source renames do not rerun those results or select a visual. Physical passkeys,
assistive technology, native language, live mail, real staff provisioning,
application shell/portal, whole-host memory and deployment remain separate checks.

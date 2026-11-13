# Tax filing workspace UI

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
uses disposable delivery records and fake SES only.
The owner selected the responsive **Conversation inbox** composition. This visual
selection does not authorize live intake, preparation assignments or email delivery.

## How the code connects

`conversation-inbox.tsx` composes the existing list and conversation stores. A
42.5rem **content-container** breakpoint shows the permitted queue beside a selected
conversation; narrower tablet panes and phones use the same list/detail routes.
The shared Staff navigation is not replaced. `case-reference.tsx` shortens only
the visible UUID, retaining its distinguishing suffix and full accessible value.

List refresh/pagination first conceals the conversation. Each successful list
snapshot for the current admitted viewer then triggers a fresh selected-case read,
including when that case is absent from the bounded page. Failure, concealment,
another viewer or an obsolete route cannot reveal the previous detail. The parent
supplies current admission/epoch and its stable selection callback. The embedded
workspace does not start a competing visibility-restoration read. Navigation
controls recheck live store state and pause during unresolved writes.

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
has a scrollable body and reachable header/footer; the conversation follows natural
page scrolling. Cursor continuation remains bounded, with no horizontal overflow
workaround hiding content. Conversation paging retains an independently expanded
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

The browser does not call `src/server/email.ts`. The canonical reply service
atomically stores the message, audit, encrypted per-client delivery intent and
ID-only job for the shared worker. Clients see status for their own email copies;
authorized staff see aggregate progress without addresses or provider IDs.
Service acceptance is labelled separately from inbox delivery. This requires the
reviewed draft schema and restricted grants before environment activation.

Mail includes the full reply and a normal, permission-checked portal CTA. This
slice directs replies to the portal; direct email ingestion remains unimplemented.
Lark sends do not automatically append case history. No attachments, document
links, preparation, custody, export or signing rights are added here. Whole-host
normal RAM remains a measurement target rather than a tested guarantee.

`tests/browser/client-case-conversation-host.mjs --preview` describes the bounded
composition without starting it; `--run` is the explicit disposable native
Account/Staff/Case host with fake SES. It does not read private environment files
or connect to retained databases. Its factor evidence is seeded and does not
prove a physical authentication ceremony. Exact current checks belong to the
execution board and dated Case receipt.

## Verification

From `apps/web` with existing packages:

```sh
pnpm exec node --test --test-name-pattern='Staff case' tests/browser/staff.test.mjs
pnpm exec node --test --test-name-pattern='Account case conversation' tests/browser/account.test.mjs
pnpm exec node --test tests/browser/case-conversation-handler.test.mjs
```

The first two commands select the Staff list, Staff detail, and Account
conversation sections. The third runs their shared server handler checks.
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

Source renames do not rerun those results or select a visual. Physical passkeys,
assistive technology, native language, live mail, real staff provisioning,
application shell/portal, whole-host memory and deployment remain separate checks.

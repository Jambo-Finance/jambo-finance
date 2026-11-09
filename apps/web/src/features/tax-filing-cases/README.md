# Tax filing workspace UI

Scope: this is the **case-conversation** UI slice. Its assignment picker grants
support participation; it is not the preparation/reviewer work-assignment queue
or general customer/account/technical helpdesk. Compose its content within the
tax filing workspace and shared parent dashboard under the recorded module
contract; do not infer a standalone dashboard from this component's test host.
The full local scope matrix is
`docs/architecture/ARCHITECTURE.md#shared-admin-dashboard-module-boundary`.

This is reusable React application code, currently **unrouted**. There is no
production application page, Route Handler or Server Action for this feature.
The original loopback review uses synthetic in-memory operations. The connected
native-Auth runner uses these same components through `conversation-client.ts` and the server
workspace adapter against an owned disposable PostgreSQL cluster. Its current
schema includes migration `0008`; the separate owner-local `0007` path is held pending
an explicitly authorized migration and refreshed review. Neither mode sends email.
This remains a review candidate, not a visual
selection or live-intake release.

## How the code connects

`conversation-contracts.ts` derives JSON result types from the existing server services using
type-only imports. Those imports disappear from the browser build: no database,
Auth server, session binding or token enters the client bundle. `ConversationOperations`
defines five operations the controller needs. `ConversationResponse.viewerUserId`
comes from the server's current-user guard, never a browser claim.
It prevents one viewer's retained draft/selection from being restored for another
viewer; it is not an authorization mechanism.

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
other collaborators are not silently replaced. Lists use labelled, focusable
native vertical scrolling and cursor continuation, with no horizontal overflow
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

A **client-side host** creates the controller and its browser transport.
Do not pass this function-bearing controller/port from a Server Component as
serialized props, or pass database service functions into the browser. A production
transport must resolve current request identity, enforce applicable Auth
resource policy, validate Origin/CSRF and use private/no-store responses. No such
production transport is exposed here. `conversation-client.ts` supplies the reusable browser
transport; `server/tax-filing-cases/conversation-operations.ts` delegates to the real
services without opening an outer transaction. `conversation-handler.ts` supplies an
unrouted POST handler requiring an explicit trusted origin and resource-policy
callback. It bounds request size/time, sanitizes errors and prevents caching.
The connected host supplies `recheckTaxFilingCaseSessionAccess` on each case transaction.
That guard delegates to Auth's `recheckSessionAccess`; it includes current
session/factor/action policy rather than setup alone. The application chooses the staff or client timing
profile from current database staff-record presence under the actor's user lock.
That choice grants no staff authority. `lockActor.assertLive` runs the guard after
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
assignment/reply. Creation, client reply and revocation also accept it. Inbox
listing now accepts the same third argument, for example
`listTaxFilingCases(headers, {scope: 'staff'}, policy)`. A caller must supply its
approved policy; optional service arguments do not silently strengthen existing
callers. Case membership, current staff eligibility, exact support grants,
preparation, document custody and signing authority remain independent checks.
No production transport is mounted.
Existing assignment/revocation remain capability based
under controlled founder provisioning; the directory adds the narrower bootstrap
provenance check. UI visibility does not strengthen mutation guards.

## Mail and document boundaries

The existing `src/server/email.ts` sender is not called by the browser. Case mail
needs a durable authorized message/job boundary, correlation and separately tested
reply ingress; those are not implemented here. Saved messages prove persistence,
not email delivery. The canonical architecture/mail contract owns Lark/SES channels
and current operational gates. This component renders no document links and grants
no preparation, custody, export or signing authority.

## Verification

From `apps/web` with existing packages:

```sh
pnpm exec node --test tests/browser/case-conversation-controller.test.mjs tests/browser/case-conversation-client.test.mjs tests/browser/case-conversation-handler.test.mjs
```

Controller, browser HTTP client and server handler tests cover different layers;
see [browser checks](../../../tests/browser/README.md) and
[database suites](../../../tests/database/README.md) for exact isolation and effects.
The current [connected runner](../../../tests/browser/connected-auth-case.md) supports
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

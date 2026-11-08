# Tax filing workspace UI

This is reusable React application code, currently **unrouted**. There is no
production application page, Route Handler or Server Action for this feature.
The original loopback review uses synthetic in-memory operations. The separate
explicit local-database runner connects these same components through `http.ts`
and the server workspace adapter to the intended local PostgreSQL database.
Neither runner sends email. This remains a review candidate, not a visual
selection or live-intake release.

## How the code connects

`contracts.ts` derives JSON result types from the existing server services using
type-only imports. Those imports disappear from the browser build: no database,
Auth server, session binding or token enters the client bundle. `WorkspacePort`
defines five operations the controller needs. `WorkspaceEnvelope.viewerUserId`
must eventually come from the server's current-user guard, never a browser claim.
It prevents one viewer's retained draft/selection from being restored for another
viewer; it is not an authorization mechanism.

`controller.ts` owns the interaction state outside React. React's built-in
`useSyncExternalStore` subscribes to its stable snapshots. Each async operation
has an abort signal and generation; navigation, concealment or access loss makes
old results obsolete, including old denials. An abort stops accepting a result;
it cannot undo a request that a real backend may already have committed.

`workspace.tsx` renders metadata, chronological plain-text messages and the reply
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

`staff-picker.tsx` renders only when current `pickSupportStaff` permits it. Native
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

`workspace.css` uses current Outfit and theme variables, the existing Button and
native controls. `copy.ts` passes explicit labels from the two workspace message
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
through refresh. This is presentation concealment, not Auth's five-minute idle
lock, MFA/recovery/action policy, sign-out or a guarantee against capture. Those
remain gates before real exposure. There is no browser storage of conversation
text or credentials.

## The backend is retained

The real services remain in `src/server-adapters/tax-filing-cases`. This feature
does not replace them with browser permissions or synthetic storage.

| UI port | Existing server operation when transport is authorized |
|---|---|
| `read` | `readTaxFilingCaseWorkspace`, plus the server-resolved viewer ID |
| `team` | `readTaxFilingCaseSupportTeam` |
| `staff` | `listAssignableSupportStaff` |
| `assign` | `assignSupport` with expected revision and original request key |
| `reply` | `replyAsStaff` with exact grant and original request key |

A **client-side host** creates the controller and its browser transport.
Do not pass this function-bearing controller/port from a Server Component as
serialized props, or pass database service functions into the browser. The future
trusted transport must resolve current request identity, enforce applicable Auth
resource policy, validate Origin/CSRF and use private/no-store responses. No such
production transport is exposed here. `http.ts` supplies the reusable browser
transport; `server-adapters/tax-filing-cases/workspace.ts` delegates to the real
services without opening an outer transaction. `workspace-http.ts` supplies an
unrouted POST handler requiring an explicit trusted origin and resource-policy
callback. It bounds request size/time, sanitizes errors and prevents caching.
The legacy local runner supplies current-session checks solely for synthetic
development accounts. The connected native-Auth runner additionally supplies
`recheckSetupForTaxFilingCase` on each case transaction. `lockActor.assertLive`
runs it after native session revalidation at the existing post-wait, pre-write
and final boundaries; no default-connection session lookup runs under those locks.
The policy requires verified email, one verified authenticator with a current
UUID generation, an acknowledged current recovery batch and native TOTP/passkey
session evidence. Password-only and recovery-code sessions fail. It does not
bind that session evidence to the current authenticator generation or implement
staff idle/unlock/export/recovery admission. Those remain production Auth gates.
The policy is a server-selected callback, never browser data; the facade snapshots
it for read/team/directory/assignment/reply. Creation, client reply and revocation
also accept it. Inbox lists have not adopted this stronger policy. No production
transport is mounted, and these optional service arguments do not silently change
existing callers' assurance policy.
Existing assignment/revocation remain capability based
under controlled founder provisioning; the directory adds the narrower bootstrap
provenance check. UI visibility does not strengthen mutation guards.

## SES and Lark remain in the pipeline

The existing generic SES adapter is `src/server-adapters/email.ts`; it is not
called from the browser. Case-email delivery/outbox and incoming-email workers
are still unimplemented. The intended connected flow is:

```text
staff UI → authenticated server → authorized reply + durable job intent
                                  ↓
                           PostgreSQL job worker → SES → customer
                                                       ↓ ordinary reply
case conversation ← authorized ingestion ← SES replies subdomain
```

Saving the message and its future email-job intent must share an atomic transaction
before a worker sends. Do not call SES directly during a browser send, announce
email delivery from a saved-message receipt, or let email failure erase the saved
conversation. Persist/reconcile provider IDs and handle bounces/complaints before
live application email. This UI does not claim those operations already exist.

Lark remains ordinary employee/shared mail and internal staff DMs/groups. Its root
MX and SES custom MAIL FROM records keep their separate purposes. A Lark reply
does not automatically become a case message. The selected separate SES reply
subdomain and proposed S3/SNS/SQS/Node ingress need their own wiring/tests; fresh
root support@ intake still needs a routing decision. Document originals remain
behind portal authorization rather than passing through SES attachments. The
current feature renders no file links and grants no document/signing authority.

## Actual verification

For the intended local-database browser flow, see
[`tests/browser/README.md`](../../../tests/browser/README.md#local-postgresql-integration).
The newer [connected native Auth runner](../../../tests/browser/connected-auth-case-local.md)
uses actual browser forms for all four synthetic accounts, exact-batch recovery
acknowledgement and native returning-session MFA. Account choice in its developer
controls is a form/ledger hint; it cannot select a session or grant permission.
The runner reuses existing Auth signup, captured verification, sign-in and native
cookies. Its synthetic founder accounts use the existing provisioning tool; an
ordinary synthetic staff member receives audited, support-only eligibility.
Database runtime permissions are deliberately narrower than the operator's rights.
The browser never receives database credentials or permission-setting powers.
Stopping the runner removes its owned synthetic records while retaining reviewed
runtime grants. Public application/Auth routes remain closed.

From `apps/web` with existing dependencies:

```sh
pnpm exec node --test tests/browser/tax-filing-workspace.test.mjs
pnpm exec tsc --noEmit
pnpm exec eslint src/features/tax-filing-cases tests/browser --max-warnings=0
pnpm exec node tests/browser/tax-filing-workspace-preview.mjs
```

The controller suite executes the actual compiled controller in memory, with no
network/Auth/DB instance. It tests stale success/denial, account switches, missing
access, original retry keys, double-submit prevention, changed grants, generation
races, assignment read-after, concealment and independent pagination. Full-app
TypeScript and focused feature/fixture ESLint check the saved source. Early checks
encountered incomplete concurrently authored Auth UI files; the final full-app
TypeScript check passed after their owner completed the routing correction.

See `tests/browser/README.md` for the temporary loopback host. Real React browser
checks and screenshots are retained in the owner-local handoff receipt. Existing
backend tests establish their own server behavior; synthetic browser checks do
not establish real service transport, tax compliance, mail delivery, device/MFA/
idle acceptance, whole-host RAM or production readiness.

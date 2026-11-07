# Tax filing case services

This is server-only code, with no Route Handler, Server Action or public endpoint.
It consumes the existing Auth session contract and six tax filing case tables. Additive
migrations0004–0006 are generated for review and tested only in disposable
databases; they have not been applied to an application database. The record is
a tax filing case, its screen is a tax filing workspace, and preparation
follows a tax filing workflow. A tax return is the prepared artifact. General technical support
is separate. Historical migrations0000–0005 retain their identities and bytes.
0005 is the prior filing_request rename;0006 renames those retained tables/columns/
constraints/indexes and the creation audit label to tax_filing_case in place,
preserving record IDs, messages, revisions and grant history.

## How the files connect

`context.ts` owns the common transaction boundary. `creation.ts` owns draft
initialization. `support.ts` owns staff assignment and revocation.
`conversations.ts` owns staff/client replies and bounded reads. `inbox.ts` owns
bounded client, assigned-staff and manager tax filing case lists. Each
imports `server-only`, preventing accidental use in client bundles. Existing
Auth and database modules are consumed without modification.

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

Management requires current active support-handler and management capabilities.
Only controlled founder provisioning should grant management; company email or
public signup never grants it. Ordinary staff cannot assign themselves. A founder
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

`readTaxFilingCaseWorkspace(headers, { taxFilingCaseId, after?, limit? })` authorizes a current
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

## Tax filing case lists

`listTaxFilingCases(headers, { scope?, cursor?, limit? })` defaults to the client's
own active memberships. Explicit `staff` scope requires active eligibility and
an unrevoked grant at the same eligibility revision; `manager` scope requires
active management capability. Input never selects an account ID. Suspended staff
retain independent own-client access, not their staff queue.

Pages contain only ID, tax year, workflow state, revision and creation time, with
25 rows by default and a maximum of50. `(createdAt,id)` keyset cursors retain
PostgreSQL's six fractional digits; JavaScript Date alone would lose microseconds.
After discovering at most51 authorized IDs, the service locks them in sorted ID
order, rechecks current access and session validity, then returns a page. A changed
permission while waiting returns `TAX_FILING_CASE_ACCESS_CHANGED` for refresh,
without leaking a partial page or cursor. No messages, documents or email addresses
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

Before exposure, finish applicable Auth MFA/idle/recovery/action policy, real
founder/bootstrap and migration/runtime-grant rollout, route Origin/CSRF controls,
localization and UI/browser checks. Staff-administration and client-membership
administration/regrant writers are not implemented here. Initial self-membership
is created only with a new draft. Email, attachments, document custody, signing,
workflow transitions and routes remain separate. No package, fork, Redis or extra
process was introduced. Whole-host memory remains unmeasured.

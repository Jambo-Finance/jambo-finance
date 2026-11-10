# General ticket services

This module owns general account/technical tickets, separate from tax filing
cases, preparation assignments and case-conversation grants. The G1b tables contain
ordinary Staff approvals, tickets, plaintext messages and typed ticket/access
history. G1c adds separate reservations, challenges, hashed abuse budgets, requester
language and durable delivery records. The native HTTP entry is `/api/general-support`;
the guest entry is `/api/general-support/guest`. Actual database/grant
activation, application release and live acceptance remain separate.

## Identity and authority

Verified native account requesters create and list/read/reply/reopen their own
tickets by exact account ID. Customer operations remain available independently
of Workspace membership; staff-only operations never fall back to customer mode.
All account operations preserve current Auth setup/factor, recovery restriction,
server-selected timing, idle lock and absolute session checks.

Current Workspace Admins with retained founder provenance are the general-support
founders. They share the inbox/replies/assignment functions, resolve any ticket and
approve/revoke ordinary Staff access. There is no independent general founder flag
or control for promoting Workspace Admins. Ordinary Staff requires active Workspace
membership plus active explicit approval bound to that exact membership revision.
All approved Staff shares all general tickets and may reply/assign/reassign; only
the current assignee with matching approval and membership generations resolves.

Workspace removal blocks module requests immediately. Re-enrollment increments
membership revision, so an old general approval or assignment cannot revive.
Admin approval/revocation is atomic with its typed access event and retry key.
The writer shares the Workspace membership advisory lock, then sorted Auth user
NO KEY UPDATE locks, current session/policy, membership and approval locks. Other
operations retain sorted users -> session/policy -> membership -> approval -> ticket.
Rechecks after waits and before protected completion can roll back late expiry.

The shared admission consumes `readGeneralSupportCapabilities` from
`capabilities.ts`. Its result is navigation guidance, not a credential or action
grant. The transaction-level services independently enforce the same current data.
Case-support booleans, email equality and Lark membership confer no authority.

## Request flow and DTOs

`route-handler.ts` selects the real POST route and uses Auth's configured transport
validation. `http-handler.ts` bounds JSON bytes/time, requires exact same-origin
transport and dispatches its operation allowlist. It returns `{data: result}`;
every account result includes `viewerUserId` and `viewerSessionId` captured inside
that operation's actual native transaction. These are correlation IDs, not bearer
tokens. Request payloads cannot supply identity/role facts. Every mutation requires
the expected viewer ID, checked before transaction writes.

`tickets.ts` returns scoped lists, threads, assignment candidates and mutation
receipts. Customer `read` and staff `readStaff` are distinct. DTOs omit contact email,
proof identifiers, credentials, internal event rows and unrelated tax/account data.
Actual account display names are read only after the ticket/list is authorized;
missing names stay null and guests have no invented account identity.
Display names are trimmed and limited to4096 UTF-16 code units at the output
boundary. Empty or oversized retained names become null rather than being
truncated or replaced with private email. This keeps every ticket/author/picker/
approval projection within the same browser DTO contract without changing Auth
storage or account-name policy. Message
authorRole records the contribution when sent: an Admin posting through their
customer ticket is a requester, while a staff reply records Admin or Staff.
Assignment role is also recorded when assigned. These labels do not grant access.

Each write authorizes before retry lookup. Its UUID retains the original canonical
payload, contribution role, expected revision and target generations. A changed
request conflicts. A reply preserves status; reopening remains explicit. Message
numbers are decimal JSON strings, including values above the JavaScript safe integer
limit. Reads are bounded and ticket cursors compare PostgreSQL timestamps in SQL.

## Guest proof and durable notifications

The separate guest API issues a six-digit email code valid for ten minutes, with
five wrong attempts and a sixty-second resend cooldown. Database-backed email,
client and global budgets bound issuance. Unverified contact creates no visible
ticket. Successful proof reserves one ticket for thirty minutes; creation, read,
reply and explicit reopen require that exact browser/ticket generation. Proof
expiry, replacement or close conceals the browser context. Re-entry requires a
fresh code for the exact guest ticket. Signed-in tickets retain native sign-in;
matching email never merges records or grants account, case or document access.

The HttpOnly, host-only, SameSite=Strict cookie uses Secure on HTTPS, with the
configured loopback exception for local development. The endpoint validates the
actual configured request origin. `GENERAL_SUPPORT_PROOF_KEY` is independent of
Auth and of `MAIL_DELIVERY_KEY`. Codes have keyed verifiers; their short-lived
worker payloads are encrypted and purged on consumption, acceptance, skip or
expiry cleanup. No credential or recovery system is replaced.

`tickets.ts` and guest services write requester receipt, Staff reply and resolution
intents in the same transaction as their domain event. Requester replies,
assignment and reopening send no notice. Exact mutation retries reuse the original
intent. The portable package inserts ID-only jobs into the reviewed pg-boss queue
on that same connection. A separate worker rechecks current source/contact before
SES submission. Staff uses its inbox; notices contain a brief event and portal
link without message bodies. Email replies and support attachments remain outside
this batch. Submission acceptance is distinct from delivered or monitored mail.

All web instances and the worker must share the reviewed `PUBLIC_APP_ORIGIN` for
outbound portal links and queue eligibility. `BETTER_AUTH_URL` remains each
instance's transport/cookie origin. This permits local/ngrok requests to use the
shared development queue without letting a request choose an email link origin.
Missing or invalid outbound origin fails closed. Host cookies do not cross sites;
a notice opened at the configured portal may require fresh one-ticket proof.

## Source verification and activation

The legacy G1a/G1b database fixtures use the registered0010 baseline plus the four
ticket tables. G1c uses that saved populated baseline, five additive access/mail
tables and the separately installed queue. All fixtures use owned Unix sockets
and synthetic data. The dedicated runtime consumes real
native current-session/resource functions and the actual Workspace admission/helper;
it must not use the legacy isolated Workspace unit seam for general capabilities.
Schema, populated migration rehearsal, service/race and HTTP tests have different
purposes. Source files or intended assertions do not themselves record a passing
run. Consult the current execution board and dated receipt for actual evidence.
The composed service fixture consumes the existing restricted runtime profile
with `staffWorkspace: true`, including the narrow membership UPDATE right needed
for PostgreSQL row-locking reads, then the general-support supplement. It exercises
the real Workspace admission and removal services rather than substituting a
capability mock. Intake tables are retained by the baseline, without expanding
the support runtime's intake permissions.

The saved SQL/snapshot under `migrations/drafts/` are unregistered candidates.
The pure `scripts/general-support-permissions.mjs` renders narrow candidate grants,
including ordinary Staff approval columns required by Admin-checked services.
The separate mail renderer provides candidate web, worker and review profiles.
Neither connects, applies rights or promotes a Workspace role. Main migration
configuration/journal, real permissions and deployment were not changed by General.
The dated G1c receipt records actual pure, disposable PostgreSQL, build, browser
and language checks with their limits. Activation must rebase/register the drafts,
review/apply narrow rights, package/supervise the worker, supply compatible private
keys/origins, select polling/cost and metadata retention, and establish current SES
recipient/quota/feedback acceptance. These are release dependencies, not effects of
source completion.

The source issuance ceilings are three per email, twenty per client and two
hundred globally per ten-minute window. They limit this proof endpoint only;
they do not reserve daily SES quota for Auth/invitations or coordinate other
senders. Review aggregate daily capacity and sandbox recipients before activation.

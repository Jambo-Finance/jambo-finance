# General Support

General Support handles account and technical tickets. Clients use `/account/support`,
approved Staff and Admins use `/staff/work/general-support`, and guests use
`/support`. Each route sits under the locale segment. Tax filing case
conversations use the separate Case module.

## Identity and authority

Verified clients can create, read, reply to, and explicitly reopen their own
tickets. Ordinary Staff need approval tied to their current Workspace
membership. They can reply, request unassigned work, and resolve tickets assigned
to them. Admins can assign eligible Staff and decide claim requests. Removal or
re-enrollment invalidates stale approvals and assignments. The server rechecks
the current session and ticket authority for each protected action.

Ticket mutations use exact retry keys and the original payload. A confirmed
write remains confirmed if the next read fails. After a failed read, refresh
before sending another change. See the [Support service](../../server/general-support)
and [registered Claim migration](../../../migrations/0016_general_support_claim_requests.sql).

### Reading position after a tab switch

Ticket views conceal protected content on tab hide. After fresh admission, the
same ticket and grant can restore the previous reading position using authorized
history pages. A denied ticket clears the saved position. The Staff queue stays
beside the reader on wide screens. On phones, Back restores the active queue filter.

<a id="g1c-guest-screens"></a>
## Guest tickets

Guests verify an email code to open or resume one ticket. Proof is bound to the
current ticket and generation. The guest flow does not establish Account or
Staff access. The support proof key and mail delivery key have separate roles.
See the [guest API](../../../src/app/api/general-support/guest/route.ts) and
[guest proof and delivery checks](../../../tests/database/README.md).

For an open guest request marked by the server as a lost authenticator,
the assigned founder can draft a reply for review. The hosted page has
no approval control. An email code for a ticket cannot restore sign-in.
Use the [account recovery guide](../authentication/authentication-guide.md#restricted-recovery-code-sign-in)
for the two customer options. When both are unavailable, keep the
request open. Never request passwords or codes in Support.

### Staff email, Next actions and desktop notifications

Portal requests appear in Work. Staff can opt in to browser notifications in
**My account** for the current browser and sign-in. Next actions and email use
their own eligibility rules. Push messages omit private ticket content and link
back to authenticated Work.

Use the compatible worker, reviewed schema and restricted roles before enabling
Web producers. Review delivery eligibility and feedback handling first.
[Worker settings and release order](../../../../worker/README.md#staff-workspace-notice-delivery) ·
[Support migrations](../../../migrations/README.md#general-support-claim-and-staff-notices).

Staff and Admin replies create a brief requester notice with the saved reply.
For open and resolved tickets, requester and guest replies can notify the
current assignee. An unassigned ticket can notify the Support mailbox only
if that separate alert is enabled. Assignment and claim alerts require an
open ticket. Replies leave the resolution unchanged. Only the requester can
reopen the ticket.

Exact retries add no duplicate. The worker checks that the intended recipient
still qualifies and skips self-notices. A later resolution or reassignment
cancels an earlier pending requester reply notice. Enable the compatible
worker before enabling Staff delivery on Web. The shared mailbox has its
own approval requirements.

If a client reports a missing Case notice, guide them to Dashboard. Refer a
missing saved Case action or a disputed notice to authorized Case Staff; Mail
owns delivery review. General Support reply notices and saved Staff Case notice
outcomes have separate records and permissions. Keep tax details and delivery
internals in the protected Case or operator tools. Provider acceptance does not
establish inbox arrival.

## Checks and release

From the repository root, use the existing menu or select a named run.

```sh
pnpm test --menu
pnpm test support signed-in-controller
pnpm test support guest-controller
pnpm test support-http signed-in
pnpm test support-http reply-notification-policy
pnpm test worker support-queue
pnpm test worker staff-notices
pnpm test support-db signed-in
pnpm test support-db notifications
pnpm test support-db worker
pnpm test support browser-guest-flows
```

Database sections use disposable PostgreSQL and synthetic data. See the
[database guide](../../../tests/database/README.md) for tools and build order.
The [browser guide](../../../tests/browser/README.md) covers launch and cleanup.

The December 14 server-only reply policy check reproduced an unnecessary mail
configuration failure on a suppressed self-reply. Origin validation now follows
that suppression; real notices still require canonical outbound configuration.
All three new policy checks passed without a database or sender. Scoped lint,
syntax and whitespace checks passed. No new Mail API or event is needed; live
delivery and browser response-time acceptance remain outside this result.
The [reply notification record](../../../../../docs/output/.tmp/general-support-reply-notice-2026-12-14-638qo8n4/verification.json)
owns the source audit and focused results.

### Phone reopening

`pnpm test support browser-phone-reopen` previews the focused check without
starting resources. In an assigned isolated window, add `--run` and
`--deadline-utc=<UTC stop within ten minutes>`. The existing disposable database
fixture supplies one fictional resolved ticket. The browser checks customer
reopening, Staff denial and fresh Active work/My work reads. Mail, push and the
normal app stay outside this check. It reserves 90 seconds for cleanup.

The December 10 run passed all four assertions: Staff reopening was denied,
the customer reopened once at 390×844, and the retained assignee found the same
ticket in Active work and My work after fresh reads. Visible open status took
182.4 ms in one sample; this does not establish p95 or physical-phone acceptance.
An already-open Staff queue still needs a fresh read. All owned resources closed,
and the local container was verified absent. Current tested sources stayed exact.
The [phone reopening record](../../../../../docs/output/.tmp/general-support-phone-reopen-9tNAFp/receipt.json)
owns the requests, screenshots, setup corrections and cleanup.

### Signed-in timing checks

```sh
pnpm test support browser-signed-in --run --performance --performance-samples=20
pnpm test support browser-hosted-review
pnpm test support browser-guest --run --performance --performance-samples=20
```

These browser fixtures use synthetic responses. The hosted review check
builds a temporary production app and uses local Chrome to check that
founder drafts stay editable in both languages without approving or
sending anything. Native handler timing uses
`JAMBO_SUPPORT_NATIVE_PERFORMANCE=1 pnpm test support-db signed-in` with
disposable PostgreSQL. The project [timing contract](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#interactive-response-time)
defines matched warm cohorts. That contract and the receipts below belong to
the local reference pack.

The November 30 local run completed 20 of 20 warm requester replies. Visible
Saved confirmation took 39.5 ms at p95 and Send was usable at 58.0 ms. The reply
itself stayed below the viewport. Hosted timing still needs a designated disposable Ohio Neon target and fake
delivery. Measure requester confirmation and usable Send separately, then compare
Staff queue and Admin direct entry with the same ticket and grants. Record thread,
claims, queue and joint readiness separately. The requester-reply timing fixture
is an isolated candidate. Follow the [active measurement sequence](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#project-wide-coordination-november-23).
[Requester reply record](../../../../../docs/output/.tmp/general-support-requester-reply-2026-11-30-sww9dl25/preflight.json).

Historical source, Claim and delivery evidence is in the local [signed-in walkthrough](../../../../../docs/output/general-support-foundation-2026-11-08/g1b-walkthrough.md),
[guest walkthrough](../../../../../docs/output/general-support-foundation-2026-11-08/g1c-walkthrough.md),
[Claim receipt](../../../../../docs/output/general-support-experience-2026-11-12/verification.md),
[scope compatibility receipt](../../../../../docs/output/.tmp/case-staff-notices-2026-11-18/receipt.json),
[Support optimization checkpoint](../../../../../docs/output/.tmp/general-support-commit.CPQyF4/receipt.json), and
[execution board](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).

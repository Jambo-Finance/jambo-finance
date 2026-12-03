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

### Staff email, Next actions and desktop notifications

Portal requests appear in Work. Staff can opt in to browser notifications in
**My account** for the current browser and sign-in. Next actions and email use
their own eligibility rules. Push messages omit private ticket content and link
back to authenticated Work.

Use the compatible worker, reviewed schema and restricted roles before enabling
Web producers. Review delivery eligibility and feedback handling first.
[Worker settings and release order](../../../../worker/README.md#staff-workspace-notice-delivery) ·
[Support migrations](../../../migrations/README.md#general-support-claim-and-staff-notices).

## Checks and release

From the repository root, use the existing menu or select a named run.

```sh
pnpm test --menu
pnpm test support signed-in-controller
pnpm test support guest-controller
pnpm test support-http signed-in
pnpm test support-db signed-in
pnpm test support browser-guest-flows
```

Database sections use disposable PostgreSQL and synthetic data. See the
[database guide](../../../tests/database/README.md) for tools and build order.
The [browser guide](../../../tests/browser/README.md) covers launch and cleanup.

### Signed-in timing checks

```sh
pnpm test support browser-signed-in --run --performance --performance-samples=20
pnpm test support browser-guest --run --performance --performance-samples=20
```

These browser fixtures use synthetic responses. Native handler timing uses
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

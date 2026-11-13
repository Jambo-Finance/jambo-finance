# General Support

Codex workstream `General Customer Support & Tickets`
(`01a1be13-7b99-7dc3-9dc5-a5e51bbdf6a0`).

General Support covers account and technical tickets. G1b uses the existing Staff
Workspace and Account providers for staff handling and signed-in customer requests.
G1c adds the public guest flow and brief requester notifications. The registered
schema stores Staff approvals, tickets, plaintext messages and typed ticket/access
history, plus guest reservations, challenges, hashed abuse budgets, requester
language and durable delivery records. Tax filing cases, preparation assignments
and case-conversation grants have their own services and authority.

## Follow a screen action

The small route entries render `pages.tsx` inside the existing Staff Workspace or
Account provider. `boundary.ts` subscribes to that parent's current identity,
session and capability state. It aborts and conceals module requests synchronously
on access/identity loss or tab hiding; return requires fresh parent admission.
The module loads only when its route is visited.

`http-client.ts` calls the same-origin `/api/general-support` endpoint with bounded
JSON and validates the result shape. `controller.ts` compares both returned viewer
IDs with the current parent binding before retaining data. A pending mutation keeps
one immutable body, request UUID, ticket and revisions for explicit exact retries.
Late work cannot update or navigate another account. A confirmed write followed by
a failed refresh stays confirmed and requires a fresh read before another write.

Replies retain the already loaded history and their acknowledged message while
loading the next bounded page. Visible sequence gaps retain a load-more control;
they never imply complete history. The page restores focus to the composer or
heading only while the original identity/admission is current, and focuses exact
Retry for uncertain writes. Nothing is persisted in browser draft storage.

### Reading position after a tab switch

Client and Staff ticket views keep the first visible message and its offset in
memory while the tab is hidden. The view restores that position after a fresh
session check and selected-ticket read for the same sign-in, ticket and Staff
grant. The normal authorized cursor refills any pages needed to reach the saved
message. A denied ticket clears the saved position.

Run `pnpm test support browser-signed-in --run` to check both signed-in ticket
views with synthetic HTTP responses in Chrome. The existing loopback driver
holds the session check and ticket read separately. The thread remains concealed
during both checks and restores the saved position when both succeed.

## Identity and authority

Verified account requesters create, list, read, reply to and explicitly reopen
their own tickets by exact account ID. This access is independent of Workspace
membership. Staff operations require current staff authority. Native account
operations enforce current Auth setup, factor, recovery restrictions, server
timing, idle lock and absolute session expiry.

Current Workspace Admins with retained founder provenance share the inbox,
can reply and assign or reassign tickets, can resolve any ticket and can
approve or revoke ordinary Staff access. Ordinary Staff need explicit approval
bound to their current active Workspace membership revision. Approved Staff
share all general tickets and can reply and assign or reassign work. To
resolve a ticket, an ordinary Staff member must be its current assignee with
matching approval and membership generations. Workspace administration owns
Admin enrollment. General Support has no separate founder flag.

Workspace removal blocks module access. Re-enrollment advances the membership
revision, invalidating the previous approval and assignment. An approval change
commits atomically with its typed access event and retry key. That writer first
takes the shared Workspace membership advisory lock. Account operations then lock
sorted Auth users with `NO KEY UPDATE`, followed by current session/policy,
membership, approval and, where applicable, ticket. Current policy is checked
after lock waits and before protected completion so late expiry can roll back a
write.

The shared admission uses
[`readGeneralSupportCapabilities`](../../server/general-support/capabilities.ts)
for navigation. Each protected transaction independently authorizes its action.
Case-support flags, email equality and Lark membership grant no general-ticket
access. General Support grants no account recovery, case, document, preparation
or signing authority. See COM-001/003 and the
[execution board](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).

## Transport and ticket data

The [server handlers](../../server/general-support) use Auth's configured
transport validation for same-origin POSTs to `/api/general-support`. The HTTP
handler bounds JSON bytes and read time and dispatches only allowed operations.
Each account result includes `viewerUserId` and `viewerSessionId` captured inside
the native transaction for browser correlation. Every mutation checks the
expected viewer ID before writes and derives identity and role from the server.

Customer `read` and staff `readStaff` apply their own scopes. DTOs omit
contact email, proof identifiers, credentials, internal event rows and unrelated
case/account data. Account display names are fetched after authorization, trimmed
and limited to 4,096 UTF-16 code units. Missing, empty and oversized names return
null. Guest messages carry no invented account identity. The message author role
and assignment role retain their value at the time of the action. An Admin replying
to their own ticket through the customer flow is a requester for that message.

A write authorizes before retry lookup. Its UUID retains the canonical payload,
contribution role, expected revisions and target generations. A changed payload
conflicts. Replies preserve status. Message sequences use decimal JSON strings,
including values above JavaScript's safe integer limit. Reads are bounded and
ticket cursors compare PostgreSQL timestamps in SQL.

## Copy and design brief

English and Tanzanian Swahili are drafted together for the actors and actions above.
Copy describes exact retry for uncertain writes and keeps a confirmed write distinct
from a failed refresh. Visitor text makes no promise about delivery, response times,
live chat, recovery or legal outcomes. Names come from authorized DTOs and
example names stay out of product lists. New Swahili still needs native and
qualified review.

Actually read before authoring: `.agents/skills/jambo-language-review/SKILL.md`,
and its historical November 8 workflow, rubric, glossary and reference pack;
`docs/skills/taste/PROJECT.md` and its complete fourteen-skill catalog;
`docs/skills/taste/skills/{gpt-tasteskill,minimalist-skill,soft-skill,redesign-skill,output-skill}/SKILL.md`;
and `docs/design/PROTOTYPE_CANVAS.md`. Existing Staff Workspace, case conversation,
Account and shared Button/TextField source supplies the implementation references.

Concrete Taste use: restrained reading hierarchy, full readable identity/role
labels, explicit loading/empty/error/uncertain states, quiet borders and responsive
list/thread forms. Existing Outfit, plum/ivory tokens and shared controls override
upstream font, palette, icon and radius defaults. Marketing AIDA, randomized heroes,
imagery quotas, cinematic spacing, GSAP, decorative overlays and new icon/font
dependencies do not fit this operational surface. No simulated random execution,
canvas authoring or artwork changes occurred. The public-page, raster image,
brandkit, Stitch, brutalist, experimental and legacy alternatives are excluded.

Contextual language review read the Swahili independently, then checked the pair
for requester versus staff/Admin authority, status versus reply, exact retry and
uncertain outcomes, and absence of delivery/recovery promises. The current shared
`Mfanyakazi`/`Msimamizi` role vocabulary and localized Workspace name are reused.
Access states describe whether the listed person has permission, rather than
claiming worker qualification. Assignment names identify retained responsibility;
the picker uses current eligible roles and messages retain the role when sent.
The glossary's two bounded public-page entries do not approve this new copy.
This agent found no additional meaning/role issue in the final bounded copy;
Swahili naturalness and secure-interface qualified/native review remain pending.
No legal conclusion or artwork/OG review was needed; there is no new image text.

## G1c guest screens

The public `/[locale]/support` entry verifies contact before collecting ticket
content. `/[locale]/support/[ticketId]` reopens only that guest ticket after proof.
`guest-controller.ts` owns a separate ticket capability binding, never a native
Auth viewer. Hiding the tab conceals content and aborts reads; return requires
server status before revealing it. An absolute local deadline conceals expired
proof. Cross-tab messages carry only a generic change signal and require a fresh
status check, without sharing codes or content.

During readmission the guest page keeps the last admitted body height and uses
a static skeleton in that space. A visitor scrolled into the thread can still
see the pending state. The skeleton contains no ticket facts or actions.

An uncertain write retains its exact immutable command for explicit retry. A
confirmed write whose refresh fails remains confirmed. Loaded history and known
acknowledgements stay visible with an explicit gap/load-more state. No drafts or
proof secrets are saved to browser storage. The sign-in page contains a fixed
locale-aware support link; the entry accepts no redirect, token or Auth state.

The guest response validator rejects native Auth IDs, including nested author
and assignee fields. A binding for a different requested ticket conceals
content and allows close or a fresh status check. Close clears the view and
bootstraps an anonymous cookie before accepting a new email. Exact retry stays
bound to the original proof generation. The public catalog owns metadata and
accessible labels. Metadata carries no email address, ticket reference, code
or proof data.

### Guest timing checks

From the repository root, run `pnpm test support browser-guest-flows` with
the workspace dependencies and Chrome installed. The isolated loopback
fixture holds contact admission and tab readmission in both languages and
checks that private content stays concealed while the layout holds its space.

## Guest proof and durable notifications

The separate `/api/general-support/guest` API issues a six-digit code valid for
ten minutes, with five wrong attempts and a sixty-second resend cooldown.
Database-backed issuance budgets allow three per email, twenty per client and
two hundred globally per ten-minute window. These budgets apply only to guest
proof issuance. Unverified contact creates no visible ticket. Successful proof
reserves one ticket for thirty minutes. Creation, read, reply and explicit reopen
require that exact browser/ticket generation. Expiry, replacement or close
conceals the browser context, and re-entry requires a fresh code for that ticket.
Signed-in tickets keep native sign-in. Matching email never merges records.

The HttpOnly, host-only, SameSite=Strict cookie uses Secure on HTTPS, with the
configured loopback exception for local development. The endpoint validates the
actual configured request origin. `GENERAL_SUPPORT_PROOF_KEY` is independent
of Auth and of `MAIL_DELIVERY_KEY`. Codes use keyed verifiers. Their short-lived
worker payloads are encrypted and purged on consumption, acceptance, skip or expiry.

Receipt, staff reply and resolution intents commit with their ticket events.
Requester replies, assignments and reopenings send no notice. Exact retries
reuse the original intent. The shared mail package inserts ID-only pg-boss jobs
on the same database connection. The worker rechecks current source and contact
before submission. Staff works from the portal inbox. Requester notices carry
a brief event and a portal link without message bodies.

[ZeptoMail routing](../../../../../packages/mail/README.md) sends human replies
to requester notices to `support@jambofinance.com` in Lark. Verification codes
omit Reply-To. Replies received in Lark stay there under this flow. Attachment
handling is outside the batch. Provider acceptance records submission. Inbox
delivery and ongoing mailbox monitoring require separate evidence.
The owner reported a receipt and a reply reaching Lark on `7bed92c`. The raw
headers and corresponding ZeptoMail Agent event remain open.
[Owner acceptance](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#general-support-notice-reply-to-lark).

Web instances and the worker share the reviewed `PUBLIC_APP_ORIGIN` for portal
links and queue eligibility. `BETTER_AUTH_URL` supplies each instance's transport
and cookie origin. Local and ngrok requests can share the development queue while
mail links use the configured portal. Missing or invalid outbound origin fails
closed. Host cookies stay on their original host, so following a notice to the
portal can require fresh one-ticket proof.

## Checks and release

Use the [Support page suite](../../../tests/browser/support.test.mjs) and the
[database test guide](../../../tests/database/README.md) for the maintained test
commands and prerequisites. The signed-in service, guest service, base and guest
schema, delivery, notifications and worker sections are in
`pnpm test support-db`.
Each database section owns a disposable Unix-socket fixture with synthetic data.
The composed service fixture exercises native current-session checks and real
Workspace admission and removal. It uses the restricted runtime profile with
`staffWorkspace: true`, the narrow membership UPDATE grant needed for row-locking
reads and the General Support supplement. The baseline retains Intake tables
without expanding the support runtime's Intake privileges. The historical
rehearsals use the populated 0010 baseline and saved draft SQL. The separate
registered rehearsal checks the maintained migration chain and queue installation.

From the repository root, select `pnpm test support signed-in-controller`,
`pnpm test support signed-in-http-client`, `pnpm test support-http mail-origin`,
`pnpm test support-db` or `pnpm test support-migrations`. The existing
`pnpm test --menu` lists sections. The test guide describes required builds
and PostgreSQL tools.

The [G1b walkthrough](../../../../../docs/output/general-support-foundation-2026-11-08/g1b-walkthrough.md)
records 53 offline passes across Workspace continuation (27), client (5),
controller/boundary (15) and actual API transport (6), and a separate
PostgreSQL 18.6 receipt with 54 schema, service, race and populated migration
passes including parent checks. The scoped nonincremental TypeScript check,
application lint and Vale 3.26.0 check of 64 English segments passed. Browser
evidence covers 48 English/Swahili, light/dark and 320/768/1440 px contexts plus
seven interaction scenarios. The normal contexts predate the focus-only fix and
have a source bridge. All seven flows were rerun. The Next 16.4.5 Turbopack
production build and TypeScript phase used commit `45dc166` and 49 frozen G1b
files in an isolated copy with cloned dependencies and no configuration transform
or private environment. Owned resources were cleaned up and source and dependency
drift checks were clean.

The [G1c walkthrough](../../../../../docs/output/general-support-foundation-2026-11-08/g1c-walkthrough.md)
and [guest UI source receipt](../../../../../docs/output/general-support-foundation-2026-11-08/g1c-guest-ui.json)
record the bounded offline, PostgreSQL, build, browser and language work. The
guest authoring review clarified code receipt and one-ticket proof, removed a
duplicate live-region notice and kept all email, reference, code and proof facts
out of metadata. Browser checks used actual module
and parent components with synthetic HTTP DTOs. Native Auth and retained data
require separate evidence, as do qualified language, screen-reader,
physical-device and deployed acceptance.

Registered migrations 0011–0012 cover the General Support schema and mail
tables. The reviewed queue and compatible runtime are separate release
dependencies. The [General Support permissions renderer](../../../scripts/general-support-permissions.mjs)
emits narrow rights including approval columns needed by Admin-checked services.
The [mail permissions renderer](../../../scripts/general-support-mail-permissions.mjs)
emits web, worker and review profiles. Both render SQL only. Release requires
reviewed schema and grants, a packaged supervised worker, compatible private
keys/origins and approved queue recovery and metadata retention. Review aggregate
mail capacity across support proof, Auth and invitations, and verify recipient
eligibility and bounce, complaint and suppression handling before affected live
mail. Source verification, activation and live acceptance are separate checks.

## November 12–13 conversation, Claim and worker evidence

The [47-path candidate](../../../../../docs/output/general-support-experience-2026-11-12/general-support-experience.patch)
was verified on `b78898b` with separately pinned Staff and Account shells. Its
SHA-256 is `0230a7373e68be35e5e789639a32e5c6559f7806347ed0ea0144e7b5b816f82f`.
Both signed-in views use the subject, ticket reference, status, Back and
Refresh above the scrolling history. Messages align to the admitted viewer and
the composer stays below the history. Guest proof is one-ticket scoped. The
optional requester communication language remains separate from notification
locale. Claim checks the current viewer and revision and retains exact retry.
The current [candidate receipt](../../../../../docs/output/general-support-experience-2026-11-12/verification.md)
is a frozen record of that patch and its rollback inputs. It records 90 offline,
92 disposable PostgreSQL and 14 synthetic browser checks. Physical keyboard,
composed four-view and live mail acceptance remain separate.

Local main commit `192306f` adds the compatible worker and ticket-specific
renderer while keeping the existing Web producer. Its isolated Mail/worker
builds, 47 focused checks, two migration parity checks and Web types passed.
Monorepo owns the migration numbering and the worker-compatible rollback
release. Register the notice constraints and requester-language column before
starting the new producer. Preserve pending, in-flight and held attempts and
require review for uncertain provider outcomes.

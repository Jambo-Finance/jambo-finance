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
on access/identity loss or tab hiding. The parent session panel owns the
foreground check. After fresh admission, Support reads the selected list or
thread. If the reading position is on a later page, it fetches only through that
message using the same authorized cursor.

`http-client.ts` calls the same-origin `/api/general-support` endpoint with bounded
JSON and validates the result shape. `controller.ts` compares both returned viewer
IDs with the current parent binding before retaining data. A pending mutation keeps
one immutable body, request UUID, ticket and revisions for explicit exact retries.
Late work cannot update or navigate another account. A confirmed write followed by
a failed refresh stays confirmed and requires a fresh read before another write.
An admitted requester can compose while history loads. The confirmed create
receipt opens its ticket directly, and the destination reads the thread.

Replies retain the already loaded history and their acknowledged message while
loading the next bounded page. Visible sequence gaps retain a load-more control;
they never imply complete history. The page restores focus to the composer or
heading only while the original identity/admission is current, and focuses exact
Retry for uncertain writes. Nothing is persisted in browser draft storage.

### Reading position after a tab switch

The client and Staff ticket views save the first visible message sequence and
its offset when the tab is hidden. The position lives in memory on the current
shell controller. Restoration waits for fresh session admission and the selected
ticket read, and matches the same ticket, sign-in and Staff grant revisions.
Only those authorized responses can refill later history pages. A denied ticket
clears the saved position.

The November 13 repeat passed 13 signed-in browser flows on the working source
and 18 on the compact-header projection. Real tab returns preserved the 140 px
offset on desktop and phone for both roles in the projection. Both runs also
restored an anchor on a later page, with one additional authorized read. A
denied session or ticket stayed concealed. A new Staff grant started at the top.
The browser fixture uses synthetic responses. The two tax case views were
checked separately with native fixture sessions.

The exact `5f17bf3` signed-in acceptance passed eight synthetic Chrome flows
on Node 24.22.1. It covered Admin assignment, access approval and revocation,
ordinary Staff eligibility, requester exact retry, long history, composer focus
and mismatched-viewer denial. Real tab return restored the same history position
after separate session and ticket checks at 1440 × 900 for the requester and
390 × 844 for Staff. An initial browser interception error interrupted Back
navigation. The unchanged suite passed with a frozen install in the disposable
copy. The in-app browser opened both deployed lists read-only. The Staff inbox
loaded, and the requester list was empty. Live ticket detail, physical phone
keyboard and release timing remain open. The owned fixture, browser profile
and disposable dependencies were removed.
[Passing run](../../../../../docs/output/.tmp/support-acceptance-5f17bf3.bPH6WM/passed/review.json) ·
[Initial run](../../../../../docs/output/.tmp/support-acceptance-5f17bf3.bPH6WM/first-run/review.json).

## Signed-in timing checks

The November 15 warm target is below 2,000 ms p95 from navigation, the
initiating action, or a verified hidden-tab return to authorized usable
content or durable confirmation. Each timed browser arm uses at least
20 matched attempts per flow and profile. Report failures, p50, p95 and
maximum. Keep fresh connections, compute suspension and external delivery
as separate measurements.
[Interactive response contract](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#interactive-response-time).

**November 15 Support performance batch.** Requester replies and ticket reads
reuse their exact locked native session and owned ticket. Reply updates,
messages and audit writes run together. Notices batch delivery rows and jobs,
then wait for the worker to acknowledge the transaction barrier before
commit. Staff detail uses the bounded projection on the first page and
starts claims and the visible wide queue alongside the ticket read. It
reveals details only under the matching Staff binding. Guest requests and
verification charge all three ordered budget keys atomically in one SQL
statement and hold the existing-ticket proof through fresh expiry checks.

In the restricted PostgreSQL 17.11 fixture, a requester save with notices
off fell from 43 to 17 statements, and the owned ticket read fell from 34
to 15. The latest signed-in suite passed all 54 checks, including session
expiry while waiting for the ticket or after audit insertion. An assigned
reply with eight eligible devices creates one notice, nine delivery rows
and nine ID-only jobs. A failed wake rolls them back with the reply, and
the exact retry creates them once. Guest proof (13), notifications (8),
supervised worker (4), signed-in and guest HTTP (7 each), controller (23),
HTTP client (6), Mail (32) and isolated Web TypeScript passed.

The signed-in comparison used the mounted Support UI and real guarded HTTP
handlers on loopback Next dev, Node 26.13.0 and the same disposable Ohio
Neon endpoint (PostgreSQL 18.7), with separate synthetic databases and
restricted pooled logins. It seeded a full queue page and more than one
thread page. Each arm used fresh exact sessions, Chrome at 1440 × 900
for desktop and 390 × 844 for phone, and the same browser inputs. The two
snapshots came from local `main` at `054aa65` plus captured working-tree
changes. Before/after SHA-256 prefixes were transactions `e410dd26` /
`dad07193`, tickets `49318eae` / `194204af`, notices `f1b7c0a0` /
`238419ff`, queue `9e23c273` / `b5c5355f`, controller `1f457864` /
`239162d0`, and pages `668f2a81` / `1688f251`. This measures warm use on
the verified synthetic database; no ngrok or live release was involved.

| Warm Staff Support flow (20/20 each) | Before p50 / p95 / max (ms) | After p50 / p95 / max (ms) |
|---|---:|---:|
| Admin desktop, pending claim | 8433 / 10776 / 10795 | 4060 / 4275 / 4329 |
| Staff desktop, own pending claim | 8118 / 9344 / 11704 | 3977 / 4168 / 4685 |
| Admin desktop, assigned ticket | 5916 / 6872 / 8721 | 3964 / 4268 / 4281 |
| Admin phone, pending claim | 8466 / 9265 / 9902 | 4113 / 4148 / 4159 |
| Already admitted, queue to detail | 6524 / 6725 / 6953 | 2316 / 2593 / 3198 |

The Staff claim read used 50 → 17 SQL statements for ordinary Staff and
56 → 20 for the Admin pending profile. The initial thread used 19 → 17
and 20 → 18, respectively. Phone detail made zero queue reads. Direct
entry still waits for Workspace admission before starting Support reads.
The already admitted comparison isolates the Support improvement; its
candidate still misses 2,000 ms p95. The next desk comparison should
measure admission, detail, claims and the visible queue separately. First
combine role-scoped claim names and eligibility in the bounded page. Then
coordinate a General Support target in Staff Workspace admission so the
initial data and authorized shell can share current session and membership
checks. Keep Support's current approval and final post-lock checks, omit the
hidden queue on phones, and reject old results after revocation or a binding
change.

The requester reply run times the first visible committed message separately
from an empty composer with Send usable again. Both versions used the same
fixtures: notices off, then notices on with zero, one and eight eligible Push
devices. The handler commits actual jobs; a test socket acknowledges the
worker wake. No provider delivered email or Push in this browser run.

| Requester reply profile | Before ack; ready (ms) | After ack; ready (ms) | Save SQL before → after |
|---|---|---|---:|
| Notices off | 4246/5753/5813; 6540/7160/7401 | 2077/4045/4431; 3317/4045/4431 | 43 → 17 |
| Notices on, 0 devices | 4900/6457/6956; 7206/7992/8432 | 1834/4013/4053; 3150/4013/4053 | 51 → 21 |
| Notices on, 1 device | 5100/6582/6807; 7462/8267/8399 | 1851/3958/3998; 3380/3998/5440 | 54 → 21 |
| Notices on, 8 devices | 6984/8982/8982; 9288/9950/9950 | 1854/3995/4051; 3109/3995/4051 | 75 → 21 |

Each metric shows p50/p95/max. All 80 requester replies committed in both
arms. The baseline browser timed out on one committed eight-device reply,
so that row has 19 baseline browser samples. All other reply profiles had
20 completions per arm. The owned history read used 34 → 15 SQL statements.
The fixture retried 22 before and 12 after ancillary stale-session-activity
conflicts against the current native session; no requester write was retried
for those conflicts. Each enabled profile created 20 email jobs. The one-
and eight-device profiles created 20 and 160 Push jobs. Each arm confirmed
60 worker wakes.

After a reply receipt, the controller displays the committed message and
still waits for a separate authorized history read before re-enabling Send.
The next save comparison should distinguish that read from write time.
Evaluate returning a current, authorized thread receipt from the write
transaction so a contiguous thread can resume without a blocking reread.
An exact retry must retain the original acknowledgement, preserve unread gaps
and recheck current authorization; a failed write must still keep the draft.

| Warm requester navigation (20/20 each) | Before p50 / p95 / max (ms) | After p50 / p95 / max (ms) |
|---|---:|---:|
| Direct owned-ticket open | 5462 / 5967 / 6238 | 3848 / 3891 / 3894 |
| Actual hidden-tab return | 5779 / 5833 / 5887 | 4197 / 4236 / 4251 |

The current read handler's p95 was 1,339 ms for each navigation flow. The
signed-in Ohio candidate completed 220/220 browser attempts versus 219/220
before. All eleven candidate profiles missed the strict sub-2 s target.
Cold compute and a new three-Staff display comparison were outside this
matched warm slot. The previous three-Staff and management-only idle receipt
below remains the applicable evidence for those behaviors.

The first guest browser comparison used pinned source on local `main`
(`054aa65` plus working changes), Chrome at 1440 × 900, Node 26.13.0,
loopback Next dev and restricted Unix-socket PostgreSQL. It used the real
guest controller, HTTP handler, proof cookie and database. The fixture read
the original synthetic code from its encrypted delivery row outside the
timed actions. Each flow had 20 attempts per version and zero failures.
Proof SHA-256 prefixes before/after were `e6169f8d5b3a`/`1ee8f7351ea8`
and requests `b44aa4c0f075`/`cae60fb140d5`. The guest UI stayed pinned at
`b061951180f3` and the layout fixture at `23504a52eb2c`.

| Warm guest flow | Before p50 / p95 / max (ms) | After p50 / p95 / max (ms) |
|---|---:|---:|
| Entry to usable contact form | 1308 / 1973 / 2075 | 1351 / 2593 / 3386 |
| Request code to usable prompt | 65 / 172 / 247 | 46 / 160 / 330 |
| Verify code to usable compose | 50 / 205 / 276 | 45 / 116 / 150 |
| Create to confirmed ticket | 211 / 433 / 676 | 154 / 486 / 1786 |
| Reply to confirmed thread | 80 / 326 / 332 | 58 / 225 / 518 |
| Ordinary ticket open | 1439 / 2471 / 3655 | 1484 / 3211 / 3806 |
| Actual hidden-tab return | 55 / 245 / 420 | 51 / 194 / 339 |
| Long ticket open | 1285 / 2542 / 5210 | 1545 / 2693 / 2808 |

Challenge and verify SQL fell from 21/23 to 12/14 in that fixture, and
existing-ticket status fell from 11 to 9. Direct navigation still missed.
In the 3,211 ms ordinary after sample, the browser started its status
request at 3,179 ms and the real handler took 9 ms. That arm overlapped a
separate unscored compile, so the comparison does not establish the cause
of the before/after browser difference. It identifies pre-request startup
as the slow phase in that sample. The matched guest candidate predates the
later grouped reply writes and wake change. Remote guest browser timing and
delivery remain unverified by this comparison.

The disposable Support databases, browsers and pools closed. Duplicate
builds, drivers, package copies and trial logs were removed. Exact warm
receipts and source pins remain under the [Ohio benchmark output](../../../../../docs/output/.tmp/support-native-timing.ojsUgw/).
The isolated guest shell experiment remains available for a separate
matched rerun. The shared wake probe finished and the local fixture
credential was removed. The execution board records the wake timing and
[Neon branch cleanup](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#application-performance-priority-work).

Run the existing Support browser driver from the repository root during an
isolated check window. Use the same driver and fixture inputs for both revisions.

```sh
pnpm test support browser-signed-in --run --performance
pnpm test support browser-signed-in --run --flows-only
```

The timing run records 20 cold-browser and 20 warm-browser samples by default,
with the loopback route compiler primed in both conditions. It records time to
compose, history, a usable thread, actual tab return, and confirmed create, plus
requests, cancellations and failures. The browser fixture uses synthetic API
responses and fixed delays. The regression run checks creation, retry and
concealment with mounted routes. It holds the session and ticket reads separately
on real tab returns, checking the same message and offset at desktop and phone
widths. It also checks Account shell geometry, focus and layout shifts,
authorized pagination for both roles, and session revocation with zero ticket
reads. The requester long-thread check verifies that Send starts in view at
390 × 540 and that scrolling history leaves the page in place.

From the repository root, run the signed-in controller and HTTP client tests
and the restricted [local PostgreSQL fixture](../../../tests/database/README.md).
The database run records native Auth, SQL and pool timing independently of
the browser fixture.

```sh
pnpm test support signed-in-controller
pnpm test support signed-in-http-client
pnpm test support-http signed-in
JAMBO_SUPPORT_NATIVE_PERFORMANCE=1 pnpm test support-db signed-in
```

**Staff ticket read comparison, November 13, 2026.** The read locks current
Auth and Staff authority once, then rechecks the exact session and database
clock after the ticket lock and before releasing the response. The mounted
route checks approval revocation, expiry during the ticket wait, expiry after
message projection and `409 GENERAL_SUPPORT_BUSY` on a ticket lock timeout.
Assignment and resolution rules stay the same. The 45 signed-in database
checks, 21 controller checks, six HTTP client checks, seven route checks,
scoped lint and TypeScript passed.

In the matched restricted PostgreSQL 17.11 fixture (20 samples per mode and route
per version, no failed reads), opening a ticket fell from 52 SQL statements to
19, and an empty incremental read fell from 51 to 18. Open p95 was 11.76 →
3.47 ms with a warm pool and 16.48 → 8.84 ms with a new pool. Empty read p95
was 11.05 → 3.59 ms warm and 16.02 → 7.96 ms with a new pool. A local new
pool does not represent suspended Neon. The
three-view timing gate uses real requester writes and the slowest Staff view
for each committed reply. An earlier single-schedule locked-read Neon rerun
committed all 18 writes and missed the three-second p95 target. Polling
remains confined to the pilot fixture.
[Earlier 18-reply Neon pilot](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#general-support-neon-locked-read).

Explicit Staff cursors read the ticket, bounded messages and display names
in one committed snapshot without taking the ticket row lock. Fresh Auth
checks surround that read while Workspace membership and General Support
approval stay locked. The native suite covers empty and bounded pages,
concurrent commits, revocation, and expiry during the read.
[Traced Neon comparison](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#general-support-neon-single-snapshot).

Staff queue and notice reads also reuse that locked session and authority
check. Each operation keeps its own filters and pagination. The existing
`pnpm test support-db signed-in` section checks revocation while a read is
waiting and absolute expiry before or after projection.
[Overview panel timing](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#application-performance-staff-overview-trace).

**Matched three-schedule Neon comparison, November 13.** The two versions
used the same disposable schema-only Ohio endpoint in sequence, fresh
synthetic databases and restricted six-connection pools. Only the three
`readStaff` source files differed. Each version used one assigned and two
unassigned approved Staff with separate native sessions and Chromium profiles,
25 seed messages, and three independent 18-reply schedules. The visible,
focused fixture waited one second after a nonempty read and two after an empty
one. It used the real handler and a small thread DOM, separate from the full
Staff Workspace page.

The write offsets in milliseconds were 433, 1960, 4420, 5260, 8320, 10940,
12720, 16100, 17230, 19280, 21220, 24320, 26530, 28720, 32520, 35070, 36740,
and 39510, repeated at 50 s and 100 s. The test host observed PostgreSQL
`COMMIT` completion and Chromium recorded the DOM insertion on the same clock.

| Measure | Before | After |
| --- | ---: | ---: |
| Requester replies committed | 49 / 54 | 54 / 54 |
| Requester reply HTTP p95, including errors | 13.78 s | 9.84 s |
| Commit to all three views median | 4.86 s | 2.79 s |
| Commit to all three views p95 | 9.38 s | 7.31 s |
| Commits visible in all three views within 3 s | 14 / 49 | 39 / 54 |
| Commit-to-display p95 by view | 9.36–9.38 s | 5.34–7.31 s |
| Poll HTTP p95 by view | 10.74–10.78 s | 6.57–9.85 s |
| Slowest initial Staff open, three concurrent samples | 4.93 s | 2.14 s |
| Warm Admin open p95, navigation to history (20 each) | 4.86 s | 1.79 s |
| Cold Admin open, first request after confirmed idle | No sample | 3.84 s (one sample) |
| Last active / first idle after final app SQL | 410 s / not observed | 303 s / 314 s |

The five baseline failures returned `503 GENERAL_SUPPORT_UNAVAILABLE`; no
retry was attempted. Each committed reply appeared exactly once in each view.
Each view held at most one read in flight and kept its draft, caret, focus and
scroll. Unapproved staff, missing tickets and revoked General approval
returned private `403` responses; a revoked native session returned `401`.
Only the assigned ordinary Staff viewer could resolve. The saturated baseline
yielded no successful empty read; seven empty candidate reads used 18
statements each. Use the local matched SQL count for
the before/after comparison. The after version improved writes and display
time but still missed the three-second reply gate. Do not enable polling.

The three Staff tabs stayed open and hidden. After the separate warm Admin
opens finished, no additional app SQL ran during either idle observation.
Compute status came from read-only Neon management calls about every ten
seconds (39 baseline samples, 30 optimized); there was no SQL probe or forced
suspend. The optimized arm reached
idle on its own, then the first authorized Admin open took 3.84 s (3.76 s
from request to DOM). The Admin's existing session remained admitted under
the normal longer timeout. One cold sample cannot establish a cold p95, and
the baseline did not suspend within its observation window. The two windows
do not establish that the change made Neon suspend faster.

The measured candidate matched the three files in the shared working tree
on `edc8af3`: `general-support/transactions.ts` (`2e43243588d2`),
`general-support/tickets.ts` (`d46d380d3079`) and
`staff-workspace/access.ts` (`669f067ed5f2`), with SHA-256 prefixes shown.
The next performance check should distinguish pool and ticket-lock waits from
time spent in SQL and time until the next browser read. Keep the access checks
and run additional cold starts before treating the cold target as verified.
The local and Neon benchmark fixtures and browser profiles were removed. The
disposable branch was deleted and the retained development branch verified.
No mail, push or deployment ran.

## Identity and authority

Verified account requesters create, list, read, reply to and explicitly reopen
their own tickets by exact account ID. This access is independent of Workspace
membership. Staff operations require current staff authority. Native account
operations enforce current Auth setup, factor, recovery restrictions, server
timing, idle lock and absolute session expiry.

Current Workspace Admins with retained founder provenance share the inbox,
can reply, claim open unassigned tickets for themselves, assign or reassign
eligible Staff, decide claim requests, resolve tickets and manage ordinary Staff
access. Ordinary Staff need explicit approval bound to their current active
Workspace membership revision. They share all general tickets, can reply and can
request open unassigned work. Only the current assignee can resolve as ordinary
Staff, with matching approval and membership generations. Workspace administration owns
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

### Case Desk and claim approval

The Staff detail keeps the queue, actions and conversation visible together
on desktop. Phone uses a separate queue and detail with a capped reply field.
Back returns to the active filter. The server pages the full authorized queue
for All requests, Unassigned, My work and the role-specific Needs approval
or My pending claims filter. My work requires a current assignment generation.

A Staff request keeps the ticket available until an Admin approves or assigns
it. The existing ticket transaction serializes competing approvals. Assignment or
resolution supersedes outstanding requests. Approval rechecks the requester's
current Staff grant and Workspace membership on the locked transaction. The
Admin detail can filter pending requests and display current eligibility.
Ordinary Staff read only their own requests under their current approval and
membership generations.

The request command's `initialState` is the original receipt on exact retry.
Refresh the claim list for current state. Claim request and decline keys belong
to those claim operations. Approval also records a ticket assignment under the
same key and rejects its reuse as a direct assignment.

Run `pnpm test support-db signed-in` against the disposable PostgreSQL fixture
for exact retry, competing approvals, stale grants and column permissions.
Run `pnpm test support browser-signed-in --run` for the shared Staff and
requester browser matrix, including claim approval on desktop and phone.
The [registered Claim migration](../../../migrations/0016_general_support_claim_requests.sql)
and Web runtime grants must be applied before code using this table starts.
Ship the Staff controls with the authorization change. A Web rollback target
must retain Admin-only assignment.

### Staff email, Next actions and desktop notifications

A new portal ticket enters Work and can enqueue one internal Claim email to
the fixed Lark support mailbox. The link opens the ticket for a separate
Staff claim request or Admin action. Approved General Support staff and Admins
see their own Support updates under Overview → Next actions. Admins receive
pending claim requests. Staff receive their claim outcome or assignment, and
the current assignee receives new requester replies. An approval and its
assignment produce one update for the winner. Exact retries reuse the same
ticket event and delivery intents.

Next actions reads the ten newest applicable updates on entry or refresh and
offers older updates on demand. The protected reply and assignment flows
retain their existing permissions. Individual staff email defaults to English
until there is a stored staff language preference. The fixed Lark notice uses
the creation locale. Both email types omit the ticket subject and message
body. Desktop pop-ups are generic and link to Work, where the current session
must pass admission before private content loads.

In Staff Workspace → My account, opt in, send a test, or turn notifications
off for that sign-in and browser. A new sign-in needs a fresh opt-in. Explicit
session lock, sign-out and access revocation stop eligibility for new pushes.
An idle Workspace still requires re-admission for content. Chrome can receive
push with the tab closed while a browser process remains. Fully quit behavior
depends on the browser and OS. Staff email continues independently and Next
actions is available when they return. [Chrome](https://web.dev/articles/push-notifications-faq) · [Safari](https://webkit.org/blog/12945/meet-web-push/)

Release the compatible worker, then reconcile and register the additive
schema and restricted roles before turning on any Web producer. The Web
flags are `GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED`,
`GENERAL_SUPPORT_STAFF_NOTICES_ENABLED` and `STAFF_NOTICE_DELIVERY_ENABLED`.
Enable push separately with `STAFF_WEB_PUSH_ENABLED=true` on Web and worker and
the same `STAFF_WEB_PUSH_PUBLIC_KEY` on both. The private VAPID key and contact
stay with the worker. See [schema drafts](../../../migrations/drafts/README.md)
and the [worker release and feedback gates](../../../../worker/README.md#staff-workspace-notice-delivery).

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
one fresh server check before revealing it. Focus and visibility share that
check. Window-only focus keeps the form steady when cross-tab signaling is
available. The fallback conceals on blur and checks once on focus. Cross-tab
messages carry a generic invalidation signal. An absolute local deadline
conceals expired proof.

During readmission the guest page keeps the last admitted body height and uses
a static skeleton in that space. A visitor scrolled into the thread can still
see the pending state. The skeleton contains no ticket facts or actions.

On an explicit ticket route, status may return the first 25 messages with the
matching proof and pagination cursor. The controller checks both ticket IDs,
the current request, and the proof deadline before rendering. A confirmed
create uses its receipt to navigate directly to that route. Lost challenge
responses still use the exact status-only lookup for the original request.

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

From the repository root, run the existing guest browser driver in an isolated
copy. Use matching Chrome, Next mode, route priming and data for each revision.

```sh
pnpm test support browser-guest --run --flows-only
pnpm test support browser-guest --run --performance --performance-samples=10
```

Run two blocks per revision in reversed order to collect 20 samples per cache
condition. The driver prints its evidence folder for each run. It measures an
actual hidden-tab return and records time to
usable content, API requests, cancellations and failures. Cold disables browser
cache with primed routes. Warm first visits the route with caching enabled.
Browser responses are synthetic. The flow run also holds initial contact access
and checks desktop and phone tab returns 800 pixels into a synthetic thread.
It checks that the header and footer retain their positions, each observed
pending frame conceals the thread, and no layout-shift entries are recorded.

From the repository root, run the restricted delivery fixture with local
PostgreSQL 18 tools and the compiled Mail and worker packages. The opt-in
diagnostic compares both request sequences on the same live fixture proof and
reports SQL counts, checkout timing and a separate observed lock wait.

```sh
JAMBO_GUEST_NATIVE_PERFORMANCE=1 pnpm test support-db notifications
```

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

**November 18 Case delivery compatibility and final review.** General Support's Web delivery
intent SELECT/INSERT and worker SELECT plans include `notice_scope`. The
existing signed-in activity and supervised-worker fixtures apply only the
two reviewed scope ALTER statements after registered `0017`. The registered
migration and base mail fixture are preserved. After Case's final source
release, `pnpm test support-db signed-in` passed 53 checks,
`pnpm test support-db notifications` passed eight and
`pnpm test support-db worker` passed four on disposable socket PostgreSQL
with fake delivery. The first concurrent notification-fixture setup hit the
local shared-memory limit; rerunning that section alone passed. The checks
cover customer receipts, Staff replies, resolution, requester language, exact
retry, access revocation, rollback and one-ticket guest proof. The worker
also verifies scope-column access, restricted-role delivery, both queues
parked, zero worker database connections, no next due job and original-code
recovery after a producer crash.

Thirteen shared source, test and grant hashes matched the
[final Case receipt](../../../../../docs/output/.tmp/case-staff-notices-2026-11-18/receipt.json).
The independent source review found no actionable General regression.
General delivery IDs and replay scope checks, the post-render recipient
check and the hold on uncertain provider submissions are preserved. The
revised queue and worker need the additive column before use, including
General-only traffic. Case owns schema and release integration. This final
review changed no runtime source. Owned fixtures closed and the redundant
review logs were removed after recording their results.

Case later committed the separate prerequisite as `626ce4f` on `main`.
Its clean candidate passed 46 General signed-in and four worker checks.
The 65-check receipt above applies to the broader reviewed working tree,
including General's uncommitted optimizations. The five shared Mail/worker
source hashes still match that review after the commit. General batching,
wake, crypto, configuration and feedback work remains uncommitted.

**November 18 scoped optimization checkpoint.** The owner authorized a local
General Support checkpoint over `360bec3`. Its isolated candidate includes
the current-user and guest-proof read reductions, bounded shared HTTP reader,
concurrent authorized Staff panels and batched Staff notice jobs with a
coalesced acknowledged wake. Separate Staff composition, deferred feedback
and formatting changes are excluded. The existing Case scope and delivery
IDs are preserved. Verification uses the exact candidate on Node 24.22.1
and disposable network-disabled PostgreSQL 18.6 with fake delivery. The
fixture's additive-scope reader now accepts the committed draft's header
comment while still selecting exactly two ALTER statements. The build used
a private copy of the installed dependency graph after Turbopack rejected
external dependency links. Full checks, source pins and cleanup are recorded
in the [checkpoint receipt](../../../../../docs/output/.tmp/general-support-commit.CPQyF4/receipt.json).
The warm hosted sub-2 s target remains open against the earlier timing
evidence above.

The [Support suite](../../../tests/browser/support.test.mjs) contains the page,
HTTP and browser checks plus the named PostgreSQL sections for services, schema,
delivery, notifications and the worker. See the
[database test guide](../../../tests/database/README.md) for prerequisites.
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
locale. The historical instant-claim interaction is superseded by the approval
workflow above.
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

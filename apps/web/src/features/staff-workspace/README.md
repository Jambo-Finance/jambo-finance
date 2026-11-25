# Staff Workspace

The selected Summary strip uses `/[locale]/staff`, desktop top navigation, a
full-height docked tablet sidebar and a full-height mobile navigation drawer.
Admin and Staff share one frame. Current navigation exposes implemented routes;
new modules join this layout rather than create another dashboard or Auth flow.
On desktop, the primary links follow the logo in the same row. The profile menu
stays at the trailing edge.

## Inactivity and Overview loading

A current server check decides whether inactivity ended the session. Ordinary
Staff return through localized sign-in with the validated workspace page as
their destination. Admins use the existing concealed sign-in dialog. A response
sampled just before expiry keeps content covered and schedules one follow-up.
A denied Staff activity request also checks the current session before deciding
whether to ask for sign-in or show access denial.
For a cold locked visit with no previous admitted viewer, successful sign-in
must earn fresh native and current Workspace admission before opening the same
page. A known different account still leaves the retained work context. Full
sign-in carries only the validated route and, for submitted intake, one valid
`submissionId`; malformed or duplicate selection parameters are rejected.

Overview uses one placeholder while admission is pending. Its first admitted
render includes the guarded summary. Support updates and queue previews finish
inside that view with accessible loading status. Their results follow the current
viewer, native session and admission epoch. An expired Support read checks the
session, while access denial conceals the workspace.

Run the existing named suites from the repository root with both queue notice
flags off. `pnpm test staff workspace`, `pnpm test staff session-controller`,
`pnpm test staff workspace-db` and `pnpm test staff workspace-http` cover the
Staff changes. `pnpm test authentication-client session-redirects` and
`pnpm test authentication-client continuation` cover the shared sign-in paths.
Use the execution board's Staff inactivity entry for the matching browser
receipt, measured profile and current commit status.

**Locked deep-link recovery — November 21.** Staff110 and shared Auth
continuation18/redirect15 checks pass; the Intake11 checks are a Staff subset.
Scoped types/lint and the existing **Open conversation** English label check
pass. Synthetic browser checks exercise cold passkey/authenticator recovery,
concealment until fresh admission, retained submission and known-account change.
The shortcut was reviewed on EN light and SW dark desktop/320px phone layouts.
These are injected responses, not native sign-in, Neon or p95 acceptance.
[Scoped source, checks and cleanup](../../../../../docs/output/.tmp/staff-unlock-return.9y1fxP8P/verification.json)
retain the setup corrections and screenshots. Both private hosts/tabs are closed,
generated apps removed and viewport reset. Two byte-identical copied fixture
inputs were removed after linking their held originals. Auth/Journey received
the explicit source/check release; changes remain local and uncommitted.

## How the source connects

- The staff route layout supplies the configured origin, locale, owned catalogs,
  provider and frame; nested pages supply content.
- `controller.ts` owns current admission and both released case controllers.
  Session concealment aborts pending reads and clears visible identity/module
  data synchronously. Entry and hidden-tab return read session policy and
  workspace admission in one request. On the Case inbox or a direct conversation
  link, that request also loads the first page after checking current case
  access on the same transaction. The browser consumes it once, after admission.
  A response from another native account conceals the shell. Browser state grants
  no authority.
- `frame.tsx` reuses branding, Outfit, locale/theme controls and native session
  UI. The session panel starts admission on entry. The shell reserves the
  navigation and toolbar space and shows a static page skeleton until admission.
  On return, it reserves the last height of the same route until the current
  access and module reads finish. Keyboard focus moves from removed controls
  to the workspace when needed, and a denied check focuses the access result.
  Invitations uses the same table shape while its records load. Sign-in screens
  and the Auth client for sign-out load on demand. The full sign-in link remains available
  while a sign-in screen loads and if its code fails to load. Confirmed Admin
  expiry opens the shared native sign-in modal while private content stays
  unmounted. Resume requires a new native session and sign-in group, and fresh
  admission matching that account/session and current policy. A previously
  admitted viewer must sign in as the same account.
  A changed account exits the retained work context. The
  [inactivity section](#inactivity-and-overview-loading) covers timeout recovery.
- `overview.tsx` uses the guarded summary returned with entry on direct opens
  and readmission. It uses the standalone summary for admitted navigation or
  recovery from an unavailable bundled read. Both paths bind counts to the
  current viewer and session. The
  [loading section](#inactivity-and-overview-loading) covers initial rendering.
  “Conversations shown” counts up to 25 cases in the current conversation scope.
  **Next actions** links to Work, previews current claims or assignments, and
  shows separate General Support and Case conversation updates. Each section
  requires its own current capability and has independent Refresh and Load more
  controls. Case-only Staff do not need General Support access. Case links show
  a reference and open the existing authorized conversation. General Support
  keeps its [own recipients and delivery](../general-support/README.md#staff-email-next-actions-and-desktop-notifications).
- `work.tsx` serves the direct **Work** link at `/staff/work`. It previews up to
  three rows per view and links to the complete server-paged General Support
  queues. Case conversations reuse their existing scoped list. An explicit
  filing-case claim queue has its own entry and approval dependencies. Reads
  follow current admission, and the General Support preview also checks
  the returned viewer and session before revealing rows.
- `administration.tsx`, `data.ts` and `mutation-dialog.tsx` compose the directory,
  invitations and target-consented removal. Mutations use current revisions;
  uncertain results retain the exact body/request ID for retry. Refresh closes
  the action and reloads records. Concealment unmounts private pages.
- Staff administration uses the locale layout's shared toast for confirmed
  invitation, access and password-reset outcomes. Invitation notices distinguish
  a saved record, submitted email and replay. Delivery problems keep recovery
  guidance on the page. Toasts omit recipient details and clear when the Admin
  leaves the page, hides the tab or loses current admission.
- `account.tsx` reads the safe own-account profile and matches its viewer and
  sign-in policy before displaying read-only name/email and native security
  status. It reuses the shared profile/security sections, password-reset action
  and `/account` link. Approved General Support users can opt in, test, or
  disable desktop notifications for this browser and sign-in when enabled.
- `conversations.tsx` mounts the released case list/thread/team/picker. A case
  link starts its authorized detail read immediately. On an already admitted
  in-app navigation, the selected case runs its own resource read. The queue
  loads on the list route and in the visible wide split view. Case participation never
  assigns preparation, tax documents or general helpdesk.
- `invitation.tsx` uses native registration, verification, MFA, passkeys and
  recovery. Its server page validates one token and keys the host by origin,
  locale, token and native verification error. Verification returns to a fixed
  same-origin invitation URL. The page checks current invitation status for the
  signed-in viewer. It shows a switch-account action when the link cannot be used
  with that account. Locked or recovery-restricted sessions can sign in again.
  Finishing native setup, including the optional passkey step, leads to an
  explicit Accept invitation button once the server confirms eligibility.
  An unconfirmed acceptance can retry the same request. Success replaces the
  URL with `/staff`. Application storage retains only the invitation token hash.
- `http-client.ts` uses bounded same-origin, no-store JSON with a15-second
  deadline. API entries validate configured transport before private imports.
  Backend membership/action checks authorize every operation; link visibility
  never replaces those checks.

### Case conversation updates

`listCaseStaffNotices` delegates to the Case-owned read on the locked Workspace
transaction. It defaults to 10 notices, caps pages at 25 and accepts only an
optional UUID `afterId` and a limit. The Case service checks the current
recipient, membership revision, Staff eligibility and conversation grant. Staff
checks the native session before and after the read. Responses expose notice
ID, case ID, kind and time, without a message body or taxpayer details.

The browser validates the exact response and its viewer/session, then checks
the current admission epoch before showing results. Concealment aborts reads
and removes the section. A Case 403 refreshes Workspace admission, so losing
Case access can leave authorized General Support available. A 401 rechecks the
session. These sections use an accessible loading status within Overview and
add no second visible skeleton.

`CASE_STAFF_NOTICES_ENABLED` stays off in the development app until its
separate schema, permissions and activation checks are approved. The off path
returns an authorized empty page before touching the new table. Delivery uses
its own flag and Case-owned worker checks; UI integration does not enable mail.
Run `pnpm test staff workspace`, `pnpm test staff workspace-http` and
`pnpm test staff workspace-db` for parser, current-session, capability,
pagination and facade checks. These checks use fake responses or disposable
local PostgreSQL. They do not measure development Neon or prove mail delivery.

November 18 scoped-checkpoint verification passed 62 Workspace, 24 mounted
HTTP and 49 disposable-database checks. The database run used real PostgreSQL
18.6 in a network-disabled local Docker container after the native fixture hit
macOS's shared-memory limit. The existing adapter preserved UNIX-socket identity
and transaction checks. Six rendered phone/desktop profiles passed 20 Case
Refresh attempts each with fake 60 ms API responses and 66.0–81.9 ms p95.
Both themes, EN/SW links and additional 320/768 px captures passed. Each profile
also concealed content on one genuine hidden-tab return and restored it after
fresh admission; one attempt does not establish a return p95. Native API/Neon
timing remains unverified. The
[scoped browser receipt](../../../../../docs/output/.tmp/staff-case-notices.ki8hsdqv/commit-checks/browser-result.json)
and [named-suite checks](../../../../../docs/output/.tmp/staff-case-notices.ki8hsdqv/commit-checks/staff-candidate-checks.json)
record conditions, counts and limits.

Current founders/Workspace Admins warn after29 minutes and lock after30; ordinary
Staff warns after4 and locks after5, and clients warn after14 and lock after15.
The eight-hour absolute lifetime and separate five-minute sensitive-action
freshness checks remain independent of those idle windows. Timing selects no
workspace, case, document, reviewer or signing authority.

## Routes and module integration

The responsive header and session controls stay together when a Staff page
scrolls. The tablet sidebar and phone drawer keep their existing navigation.
Admitted `/staff/work/conversations/[caseId]` and
`/staff/work/general-support/[ticketId]` pages get a parent marked
`data-workspace-detail-slot`. The shell allocates the viewport space after the
actual header, session controls and main padding. At scale 1 the slot follows
visual viewport height. When less than 16 rem remains for the detail, or the
viewport is pinch-zoomed, use ordinary document flow. The shell does not clip
the feature root. Case and General Support own the thread header, focusable
history scroller, composer and all message behavior. Their roots should fill
the slot and use shrinkable grid or flex rows. Staff Case keeps its header and
Send outside the scrolling history. Load more messages sits at the end of the
history, and the wide queue and Details panes can scroll independently. Short
desktop windows use a single toolbar row where it fits. Lists, Overview,
Account and Administration scroll with the document.

Staff General Support ticket details use the shared Work surface. At 391 px,
the outer inset is 8 px and the section gap is 10 px. The claim-error retry
shares its row when present.

Run `pnpm test staff workspace` to verify the Frame contract, including detail
route selection, warning-state admission and concealment during a session check
or lock. Use the existing synthetic browser host for viewport and focus checks.

November 13 Staff Case follow-up used the actual Staff route and frame with the
existing synthetic HTTP fixture in Chromium. The header and Send stayed in
view while history scrolled at 320×568, 390×540, 390×844, 1280×480, 1280×520,
1280×720 and 1440×520 across English light and Swahili dark. A multiline draft
and a second history page preserved that layout at 390×540 and 1280×480. At
390×320, document scrolling kept the composer reachable. The named `staff
workspace`, `staff case-detail` and `staff case-list` runs passed 133 checks.
Web types, scoped lint and Vale for the existing English labels passed. The
loopback host and disposable browser output were removed. Physical keyboard
and deployment checks remain separate.

```
/[locale]/staff
  /account
  /work/conversations
  /work/conversations/[caseId]
  /administration/members
  /administration/invitations
  /administration/removal-requests
/[locale]/staff-invitation?token=…
/api/staff-workspace
/api/staff-workspace/session/{status,activity,lock}
```

Register permitted links in the shared navigation and add content routes beneath
`(staff)/staff`. Use the current admission generation to cancel/discard stale
reads. Each module must check its own current server capability, record scope and
assignment, and integrate workspace revocation with its eligibility before it is
mounted. Reuse native session/identity guards; support flags are not Admin roles.

`server/staff-workspace/README.md` describes the registered additive0009 migration,
48-hour invitations, removal transactions, narrow runtime rights and
preview-default Admin bootstrap. The owner selected founder1-only development
activation through the explicit v2 single-initial manifest; the original v1 pair
contract is retained. The earlier owner-led0009/runtime-grant steps were followed
by Auth-owned development activation of the dedicated SQL operator and founder1's
Admin membership/conversation management. The same Auth identity, credentials
and existing client records were retained. The registered schema history now has
eleven entries through0010 for the separately owned basic intake. See
`docs/output/client-account-c1-2026-11-09/development-activation.json` for that
dated result. It grants no founder2, reviewer or signing authority and is not
deployment/device acceptance. This source checkpoint performs no migration,
grant, account or provider action; startup and email labels never assign roles.

General technical/account tickets, preparation/reviewer assignment, filing-status
updates and client tracking, own completed-return history/contracts, name/email
editing and communications remain separately owned work. My account displays the read-only profile/security settings,
links to the native password-reset form and opens `/account` under that account's
independent access checks. Future modules have no placeholder functional route
or invented count here.

The member directory now lets a current Admin request a password-reset link for
an active Staff member with a verified email address. The confirmation shows the
recipient; it never asks the Admin for a replacement password. Requests bind the
current viewer/session, target membership revision and displayed email. The server
derives the actual recipient from the locked account row. Native Auth owns the
reset link and the recipient's password submission.

`password-reset-dialog.tsx` preserves one request ID through an explicit retry,
checks the current admission generation and validates the exact receipt before
showing a result. Unknown results stay unconfirmed; a recorded replay does not
send another link. Existing member revocation and Admin removal controls retain
their behavior. The additive `migrations/drafts/staff-password-reset.sql` audit
constraint must be registered/applied through its separate reviewed activation
before this new request can succeed against an existing database. Native completion
also needs the explicit account password/updated-at permission candidate in
`scripts/password-reset-permissions.md`; the service checks those rights before
issuing a new link. This source batch changes no retained database and sends no
real reset email.

## Original email status and manual controls — backlog

**Owner approval — November 21.** The labels and scoped permissions are approved
for local implementation at `/staff/administration/case-email`, reached through
**Administration → Case email**. The page title is **Incoming case email**.
The single [Case plan](../tax-filing-cases/README.md#original-email-preservation-and-admin-controls)
owns capture, evidence, admission, archives and background-operation semantics.

The view uses the existing Staff frame, native mailbox selector, shared buttons,
timestamps, glass surfaces, skeleton contrast and access-scoped toast feedback.
Conversation, original-save and integrity-check states are separate. Safe rows
contain only a permitted case reference, received/check times, status and a
bounded review reason; no body, raw header, provider identifier or storage key is
published. Counts describe the current page. Unknown successful-check times stay
unknown; lease/update timestamps are not substituted.

**Check for replies** and **Retry saving original** require explicit approved
mailbox access for each launch Admin. **Check saved original** additionally needs
permission to verify that retained record. Admin/Staff remain the account roles;
no grants or account changes were installed by this presentation batch. Ordinary
assigned Staff preview and client own-record access remain separate. Original
downloads still require the separate custodian/export authority and recent native
verification; this view supplies no export endpoint or download control.

`case-email.ts` in the Staff server directory reuses native `withWorkspaceActor`
Admin/session enforcement and final access checks. Its Case-owned adapter must
read current mailbox/record grants on the supplied transaction after waits and
before publication, or write bounded durable idempotent job intent there. The
browser does not run IMAP/storage/cryptography. A durable receipt must identify
the exact viewer, action, mailbox, record and request before any queued feedback.
Repeated uncertain requests reuse the same identifier; pending operations poll
only while admitted and visible. New sign-ins discard old data and selections.
Hidden-tab return requires fresh admission; polling does not renew activity.

**Integration boundary.** Case confirmed that the durable Admin operations,
scoped grant repository, status service and trustworthy last-check records do
not exist yet. The normal endpoint therefore returns an access-checked
**Case email is not connected yet** state without mailbox or message data;
manual requests fail closed. Only the isolated synthetic fixture supplies an
adapter for the local interaction checks. No real capture, retry or original
verification is claimed, and no operation is queued in the ordinary app.

Case still owns source fencing/epochs/checkpoints, admission checks, duplicate
prevention and evidence association. Already admitted originals are verified
against their retained receipt/version/hash independently of live mailbox/DNS
availability or old parent expiry. Controls cannot bypass reply eligibility,
resend, extend expired permission, move/delete mail or create in-season archives.
Live import/shared alerts remain off; held sends and provider/retention choices
are untouched. Monorepo owns future storage/runtime/schema/grant integration.

Run the existing `pnpm test staff workspace` menu from the repository root;
its named **Case email** section covers strict safe DTOs, native guard delegation,
expiry before publication, retries, sign-in replacement, permission controls and
EN/SW presentation. `pnpm test staff workspace-http` and
`pnpm test authentication-client continuation` cover the shared boundaries.
The [local receipt](../../../../../docs/output/.tmp/staff-case-email-local.u3uSGqtK/verification.json)
records exact source pins, browser samples, limitations and cleanup. Synthetic
transport does not establish development Neon/provider p95 or deployment readiness.
The English catalog passed the selected Vale check; native Swahili review remains open.

**Local checks — November 21.** Staff103, mounted HTTP21 and Auth continuation18
passed, with scoped types/lint. Eight EN/SW, light/dark, desktop/phone compositions
and 320px reflow passed. Each of four English cohorts measured20 warm samples
per flow: direct opens p95 759.1–803.6ms and queued acknowledgements32.9–62.6ms.
Swahili has one spot sample per flow, without a p95 claim. Genuine tab-return
and native/Neon p95 remain unverified. All owned private hosts/Chrome profiles and
the reproducible fixture layout were removed; source recovery preimages, runner,
screenshots and unique correction evidence remain. No commit or activation ran.

## Global Support design

Help keeps its public layout and uses individual glass on its three shortcuts
and the account support entry. Guest support uses the same public navigation,
with separate glass heading and content panels over the Help guide photograph.
The verified ticket keeps document scrolling, with a compact reply form that
stays within reach at normal viewport heights. Short viewports use document flow.

The Dashboard case conversation uses a compact heading with the case reference
and status, a scrollable history and a reply form below it. Staff Case Desk
places the admitted queue, details and thread side by side when they fit, with
the thread on the right. The full Case queue and its skeletons use three
columns from 64 rem of queue width, two from 38 rem and one below. The side
queue stays one column. The existing list and Back route cover narrower screens.
The two case headings open the shared Radix Details dialog. Its portal stays
inside the admitted content so the existing visibility and session transitions
conceal the dialog with the rest of the case. The shared glass CSS uses a 12 px
backdrop filter and solid theme surfaces when blur is unavailable or the browser
requests reduced transparency or forced colors.

### Phone case conversation

At the existing 44 rem phone breakpoint, the Staff case thread is 96% of the
viewport, capped at 30 rem. Back, Case details, Team and Assign share one row.
Assign opens the existing Support team dialog with its assignment picker
already open. The labeled actions retain their permission checks and the
dialogs restore focus to their triggers. Tablet and desktop keep their full
action labels and the existing navigation.

The reply field starts at one line and uses native `field-sizing` where
supported. Long drafts scroll inside the field after it reaches its height
limit. Send sits beside the field, and retry and validation keep their existing
controls. Run `pnpm test staff case-detail` and use
`pnpm test cases conversation-preview` for the synthetic browser fixture.
Chrome verified English and Swahili at 320–704 px, tablet and desktop controls,
and the existing dialogs and reply flow in the synthetic fixture. Software
keyboard height was simulated. [Browser receipt](../../../../../docs/output/.tmp/staff-phone-browser.DXOmBQ/receipt.json).

### Staff Workspace photography and glass

`workspace-backdrop.tsx` keeps the five-photo rotation across all Staff routes.
It advances every nine seconds while the admitted workspace is visible.
Previous and Next pause rotation, and Play resumes it. Reduced motion keeps
manual navigation. Reduced transparency and forced colors use solid theme
surfaces. The photo has a light plum tint and no blur. The headers, sidebar,
and dialogs use the current theme colors and their own 12 px filter. Overview,
Work, and both support lists and details use a 70% light or 74% dark tint with
a 12 px filter and stronger theme-derived dividers. The same surface stays
in place during access and resource loading. Staff uses a stronger fill on
the shared decorative Skeleton while keeping the existing loading announcements.
Overview puts the heading and divided metrics on one desktop row. Next actions
uses two desktop columns, with My account in a smaller panel. Work gives Needs
approval, Open requests and Case conversations separate glass panels. The
queues sit side by side on wide screens and stack on phones. Preview cards
wrap to the width of their panel. Retry remains alongside the queue error.
For either detail route,
`data-workspace-detail-layout` reserves space from the route shape while
`data-workspace-detail-slot` still marks current admission.

Run `pnpm test staff workspace` and
`pnpm test support browser-signed-in --run --flows-only` for the Work link,
Overview preview, both details and held loading stages. See the
[execution board](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#staff-work-card-and-queue)
for measured bounds and release limits.

The morning, team and evening scenes come from the reviewed workplace study.
The retained morning original is
`exec-c8faf2a5-5262-4f4d-95c7-6bc170bed1b7.png` (SHA-256
`6b596667ff085b1a3dfbe319ae49dd2977dc47f40ae828a06fba174664bc7ef1`).
The review and planning scenes are original ImageGen photographs showing men
and women working together. Their retained PNGs are
`exec-c418fd0a-5a79-4b23-92a3-dc342ec63833.png` and
`exec-d4f37a23-00df-4b4f-a869-d9b2e7961ed4.png`. All five scenes have lossy
480 and 960 px WebP encodes under `public/images/staff-workspace/`. The initial
photo is 24,534 bytes on narrow screens and 66,236 bytes on wider screens.
Later photos load as requested. Client Case uses its credited warm-home photo.
Guest support uses the credited Help request-writing photo.

### Combined browser verification

Run `pnpm test account case-conversation` for the client render and admission
contracts. Use the [combined browser procedure](../../../tests/browser/README.md#composed-conversation-layout-acceptance)
for Staff and client Case and General Support. Run
`pnpm test support browser-guest-flows` for the separate signed-out email proof
and ticket return, using the same pinned source and synthetic records.

November 13 verification used the `cf198de` source projection and the reviewed
General Support compact-header patch `0230a737` for signed-in ticket checks.
The existing uncommitted General Support changes remained in the working tree.
The combined run used Chrome and native Case fixture sessions with fake mail
and disposable PostgreSQL 18.6 in local Docker after macOS hit its shared-memory
limit. General Support used its existing synthetic HTTP fixture.

- Help passed 16 browser profiles across both languages, both themes and
  widths from 320 to 1440 px, including FAQ search, guides, navigation and the
  solid reduced-transparency treatment.
- Native Case checks covered the client and Staff detail on desktop and phone,
  the desktop Staff pane order, Details focus and Escape, concealment on actual
  tab return, fresh admission, both directions of reply, session revocation and
  client membership denial. Both Details dialogs used the individual 12 px
  filter and fit the 390 px viewport. A keyboard refresh in the client view
  made one request and kept focus on its header button through the read.
- Signed-in General Support passed 11 flows. Each of four real tab returns
  waited for admission and one selected ticket read. In the reviewed projection,
  ticket history returned to the top after re-admission. The follow-up fixed it
  and [reran the checks](../general-support/README.md#reading-position-after-a-tab-switch).
- Guest support passed 13 flows and two localized sign-in entries. The revised
  loading choices matched the live form's wrapping. Desktop and phone long
  threads kept Send visible and preserved scroll and chrome through fresh proof.
  The short viewport kept the reply form reachable by document scroll.
- The existing page runner passed 373 tests. Web typechecking, scoped lint and
  Vale for the new English Details label passed. Physical phone keyboards and
  production Lighthouse were outside these browser results.

## Desktop notifications

Eligible General Support staff can opt in from **My account → Desktop
notifications**. A registration belongs to the current sign-in. The browser
may remember permission across sign-outs. Staff turn notifications on again to
attach delivery to a new sign-in. Clicking a generic notification opens Work,
where the ordinary Staff access check runs.

November 13 desktop push probe used the source worker asset, compiled
`createStaffPushSender`, a temporary loopback fixture, generated VAPID keys,
and disposable macOS Chrome 157.0.8103.52 profiles. No Staff identity or ticket
was involved.

| Check | Observation |
| --- | --- |
| Workspace tab closed | Chrome confirmed the fixture tab target was gone and the worker did not control the workspace. FCM sometimes timed out during registration. One registered run accepted the source sender's message with HTTP 201. A subsequent registered run returned 410 in this state. A separate DevTools-injected push produced Chrome's `Push event dispatched`, `Notification displayed`, and `Push event completed` records. A native OS banner from the real FCM message remains unverified. |
| Browser fully quit | Chrome exited with code 0, its debugger became unreachable, and no process for the disposable profile remained. FCM responded with HTTP 201 to the source sender after confirmed quit. Chrome remained stopped during observation. A native OS banner in this state remains unverified. |

Run `pnpm test staff workspace` for the worker payload and click contract. For
deployed device acceptance use an opted-in test Staff recipient and trigger a
fresh General Support assignment from another session. Close the Staff
Workspace tab with the browser open for the first run. For the second, quit the
browser before triggering the assignment. Record the browser, OS, notification
settings and whether the OS shows a pop-up. An accepted provider response alone
establishes submission. The logged-out user must pass Staff sign-in and
admission when opening Work.

## Verification

From the repository root, run `pnpm test staff workspace-db` for services,
provisioning and runtime profile checks. Run `pnpm test staff workspace-http` for the mounted routes.
`pnpm test staff workspace` from the repository root runs the synthetic shell
checks, including concealment during admission and the Staff-only Admin denial.
From the repository root, `pnpm --filter @jambo-finance/web typecheck` checks
the routes, UI and server types with the rest of the web app.

Disposable native-cookie PostgreSQL checks are separate from source UI renders
with explicitly synthetic HTTP DTOs. Neither establishes real mail/device or
deployed acceptance. The execution board and dated local receipt own actual
results and unapplied rollout dependencies. Runtime imports no local docs pack.

### Submitted intake review

The configured mock intake adds a read-only list at `/staff/work/intake` and
saved submissions at `/staff/work/intake/[caseId]`. It uses the existing Staff
frame and Work page. A Work entry appears only after the protected list read
succeeds. Configuration alone grants no case access: the server requires current
Staff admission and an explicit current-revision intake-review grant for that
case on every read. This permission is separate from Support, preparation,
original-file downloads and signing. The normal mock review needs no second
Admin account or preparation-workflow activation.
Files currently show receipt metadata. An exact-version authorized preview,
file-safety processing and original retrieval are separate pending backend work;
this screen does not expose original file bytes. Use the standing
[document-security policy](../../../../../docs/architecture/ARCHITECTURE.md#5-document-security-and-processing).
The [TaxSlayer review](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#taxslayer-eapi-review)
owns professional/API applicability and office-access dependencies; local mapping
snapshots do not establish an external connector.

The navigation and Work preview share one protected list read. Entering Work or
the intake queue refreshes the lists; opening a saved-submission or permission
detail keeps its separate authorized read without refreshing the unused lists.
Initial admission, epoch and locale changes still read current results. Both an
empty list and a list with submissions offer the existing Refresh action. Repeated renders do not request
another copy, and the view does not poll. A new submission from another client
appears on the next entry or Refresh without signing out.

Configured joint test cases can request spouse upload permission before anything
is submitted. An Admin with the current case grant opens that separate request
from Work at `/staff/work/intake/[caseId]/spouse-permission`. The existing
controlled decision dialog records an explicit test grant or revocation and its
reason. Its retained request identity protects an uncertain retry. This permission
is simulated; real spouse consent, a spouse account connection and signing remain
separate. Ordinary Staff reviewers cannot use these Admin controls. Client Add and
Retry use the server's current permission result; earlier receipts remain visible.

The detail view selects the shared saved-package renderer's explicit document
presentation for the exact answers, file receipts and questions sent. Household,
income, named people/businesses, files and review notes remain visible together,
with section anchors, 16px questions/17px answers, a bounded reading width and a
solid theme-aware page inside the existing Staff shell. Saved submission time,
revision and rule/TaxSlayer mapping versions remain in the document. The Client
summary keeps its default disclosure presentation. No editing, sending, approval,
print or export controls are added. Later client edits leave the saved copy intact.
The ready review offers **Open conversation** when the current viewer has
conversation eligibility. It opens that Case's existing conversation and composer;
the destination checks the exact Case grant, including permission to send the
first Staff message. Reviewing intake does not grant conversation participation.
Viewer, native-session and admission
changes conceal earlier results; a case-specific denial leaves unrelated Staff
work available. The normal intake's configuration, saving, tests and activation
readiness belong to the [Account guide](../../../README.md#normal-intake-submissions-and-staff-review).

Run `pnpm test staff workspace` for the existing synthetic workspace checks.
Its named **Intake submissions** section covers bounded response validation,
saved-version consistency, EN/SW read-only summaries, current-viewer checks and
concealment. It uses sample responses and makes no database or account changes.
The Account-owned native checks separately exercise case authorization, repeated
sends and preservation after edits. Source completion does not enable a live
submission workflow, file provider or tax-software transfer.

**Document reading view — November 21.** Journey released only the named shared
renderer functions for an opt-in Staff presentation. Staff104 and the affected
Account intake62 checks pass, with scoped types/lint and the selected English
Vale check. Eight EN/SW default-renderer comparisons against the saved source
are byte-identical, including expanded household/income examples and both client
hint settings. The Staff suite checks visible groups, matching native section
links, immutable metadata and concealment. [Exact source, rendered checks and
cleanup](../../../../../docs/output/.tmp/staff-intake-document.wGNGgvar/verification.json)
record the local evidence and response-time qualifications. No backend, grant,
dialog, file-content or normal-runtime setting changes are part of this view.
Eight synthetic EN/SW desktop/phone theme profiles passed with all37 sample
answers visible and no horizontal overflow, including a separate320px check.
Native section links move keyboard focus below the sticky shell and preserve
the selected submission. Twenty warm synthetic opens each measured desktop
p95 1,019.3ms and phone871.1ms; native Neon and genuine tab-return p95 remain
unverified. The fixture's Node26.13.0 and stock `/sw/` HTML language qualification
are recorded, with native Swahili/assistive-technology review still open.
Private fixture/tab cleanup is complete; the owner-opened native view is retained.
The shared renderer/CSS hashes and exact patch were returned to Journey; the
source/check window is released. Changes remain local and uncommitted.

#### Native browser acceptance — November 24

The [final native record](../../../../../docs/output/.tmp/integration-readonly-2026-11-23-i_s9ar_w/staff-native-verification.json)
covers the frozen working tree, not a standalone commit or production release.
**Return after locking passed:** current Staff and separate Case conversation
admission were observed; normal human-operated sign-in restored the exact selected
submission. Saved revision 39, rule 1/mapping 1, three file-version IDs and normalized
saved-package text matched. The credential method was not inspected. EN light/SW
dark desktop/phone layouts, 320 px reflow, generated section-anchor focus and
same-Case navigation were checked; no message was sent.

**Warm direct opens: 80 ready, zero failures, 20 samples per cell.** Full host
timing includes viewport setup, native input and exact DOM readiness. Every slow
sample is retained; all four cells missed the p95 target of less than 2 seconds.

| Screen | Viewport | Nearest-rank p95 |
|---|---|---:|
| Submitted intake | 1440×900 | 3.533 s |
| Case conversation | 1440×900 | 3.446 s |
| Submitted intake | 390×699 | 3.535 s |
| Case conversation | 390×699 | 2.319 s |

**Open issue:** EN→SW language switching dropped `submissionId` from the URL,
although the displayed latest package stayed the same. The query was restored
only for subsequent layout checks; no source fix was made. Genuine hidden-tab
return has zero qualified samples because helper selection did not hide the
target. Full recovery with missing/expired cookies, account changes/access denial,
physical phone keyboards, assistive technology and native Swahili review remain
unverified. Overall acceptance stays open.

All 835 input pins and the HEAD/index/lock audit were unchanged before this note.
Unique timing, attachment-failure and screenshot evidence is retained. Helpers
were closed, no calls/inputs/idle remain, the original tab was kept, English/light
restored and viewport override reset; browser and check capacity were returned.
Serving/test files, grants, settings and runtime were untouched; changes remain
uncommitted, import/both alerts off, with no push or deployment.


**Locale selection repair — November 24, local checks passed.** The shared
language selector now accepts an optional validated destination. Staff supplies
its existing continuation, preserving the selected submission across EN/SW;
an explicit refusal prevents navigation. Existing default and Auth query handling
remain unchanged. Reused fixtures distinguish an older selected package from
the latest and retain invalid/duplicate-query refusal. Staff112, selector/reset13,
continuation18, redirects15 and routed Auth42 checks pass, with strict no-emit
types and scoped lint on Node24.22.1. The first test-fixture lint failure and its
narrow correction are retained. [Exact patch, inputs and checks](../../../../../docs/output/.tmp/staff-repair-2026-11-24/locale-verification.json)
record this uncommitted source result. Native locale acceptance and a passing
Staff p95 remain pending; the original80-row baseline and open findings above
are unchanged. No guard, grant, receipt, runtime, import or alert policy changed.

### Preparation pickup pilot

The Case-owned disposable PostgreSQL fixture enables `/en/staff/work/preparation`
and its Swahili equivalent. The page, navigation and API share the same local
fixture guard. The normal Staff build keeps the pilot closed. The current
preparation grant or approval assignment determines what appears in each queue.
My work moves ahead of Available cases when a hold or assignment occupies the
preparer's slot. A successful pickup matches its receipt to the refreshed row
before announcing the outcome and moving displaced keyboard focus. Admin review
merges approval and backup coverage by request ID. The server still determines
which decisions and backup actions are available to the signed-in Admin.
Actions carry the exact signed-in viewer and session from the current queue.
An unconfirmed action retains its request ID within the same sign-in. A lock,
hidden tab or new sign-in conceals the page. Reload follows fresh Staff admission
and verifies the queue response against the current native session.

Assigned cases shows the responsible preparer and current contributors by name.
An eligible Admin can join or take over a case before QA. Joining leaves the
current preparer responsible. Take over and Reassign use the shared Staff dialog
to confirm who will be responsible. Reassign is available to the designated
Operations Admin, and its picker loads eligible preparers with capacity when it
opens. Selecting a junior sends a 24-hour approval request and reserves the
junior's slot. The current preparer stays responsible until the designated Admin
approves. The junior can see the request under My work. An unconfirmed transfer
retains the same request ID, assignment and recipient on retry.

The same local pilot enables **Administration → Staff directory**. On wider
screens the staff list and the selected member appear side by side. On phones,
select a member to open their details. The directory retains the workspace
theme, membership actions and separate Staff invitations link.
An Admin can review a junior member's pre-seeded synthetic approval and
enable senior preparation for that approval's scope. The review deadline
limits when the pending approval can be applied. The existing membership
and support permissions carry through. Approval records the Admin and the
native session and returns the updated member details in one transaction.
The designated Admin still decides any pending case transfer. Its current
preparer stays responsible until that decision, and the case and approver are
visible in the directory only to Operations for that case or its designated
approver.

`pnpm test staff workspace` covers the route gate, directory behavior,
exact sign-in return, concealment, session replacement, access denial,
the scoped candidate list and exact reassignment retries.
Use the [Case suite](../tax-filing-cases/README.md#preparation-pickup-rehearsal)
for assignment, hold expiry, approval and backup coverage with synthetic cases.
See the execution board for [pickup readiness](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-pickup-pilot)
and [directory timings](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-access-directory-pilot).

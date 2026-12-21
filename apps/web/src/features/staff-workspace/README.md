# Staff Workspace

Staff and Admin use one localized workspace at `/[locale]/staff`. The
shared frame owns sign-in, admission, navigation, and inactivity recovery.
It adapts from desktop navigation to a docked tablet sidebar or phone drawer.
Use the [Web quick start](../../../README.md#commands) to run the application.

## Routes and module integration

| Route after locale | Purpose |
| --- | --- |
| `/staff` and `/staff/account` | Overview, recent updates, and personal settings. |
| `/staff/work` | Open assigned work, the available queues, and intake review. |
| `/staff/work/conversations` and `/staff/work/conversations/[caseId]` | Open permitted filing-case conversations. |
| `/staff/work/general-support` and `/staff/work/general-support/[ticketId]` | Open authorized customer and account tickets. |
| `/staff/work/intake` and `/staff/work/intake/[caseId]` | Select and read an exact saved submission. |
| `/staff/work/preparation` | Open preparation work when the local pilot is enabled. |
| `/staff/administration/{members,invitations,removal-requests}` | Manage membership, invitations, and removals within current permissions. |
| `/staff/administration/case-email` | Show the current connection state for Case email. |

### How the source connects

`frame.tsx` and the Workspace controller supply the same viewer and admission
epoch to each module. Work and conversation details use the shared
`data-workspace-detail-slot` contract. The
[server guide](../../server/staff-workspace/README.md) owns native admission and
the mounted handlers.

### Accepting an invitation

A current invitation opens sign-in for an existing account or registration for
a new one. The email field starts with the invited address. An unavailable link
stops before the form, and a temporary lookup failure offers **Retry**. An
accepted link opens ordinary sign-in with an empty email field. Staff access
still requires the intended verified account and current membership.

The recipient signs in and chooses **Accept invitation**. If the reply is lost,
Retry uses the same request ID. The server can return the saved result without
adding another membership. The confirmed action opens the localized `/staff`
route without the invitation token.

Run `pnpm test staff workspace` for the entry and retry states, and
`pnpm test staff workspace-db` for the invitation lifecycle and restricted
database permissions. The December 8 checks passed in English and Swahili at
desktop and tablet sizes. The warm local browser measured p95 of 1.10 seconds
or less across entry and Retry, with 20 attempts per action and profile. Full
sign-in and acceptance passed with fictional accounts. Timings for those actions
and physical-device acceptance for this change are still open.
[December 8 verification](../../../../../docs/output/.tmp/auth-staff-invitation-entry-2026-12-08.utAmi5aM/verification.json).

### Inactivity and Overview loading

Overview loads the admitted summary, then shows progress for protected updates
and queue previews. Lock and hidden-tab return require fresh admission.
A valid sign-in return preserves the selected route and one valid
`submissionId`. Staff return through localized sign-in, and Admins use the
concealed sign-in dialog. See [session controls](#staff-session-controls)
for the browser integration.

<a id="global-support-design"></a>
<a id="phone-case-conversation"></a>
<a id="staff-workspace-photography-and-glass"></a>

Work uses a queue and detail layout. Phones return to the same list page
and focus the selected item. Administration uses the same list/detail pattern.
See the [selected layouts](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#staff-work-card-and-queue),
[design handoff](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#staff-workspace-global-support-design-review),
and [browser procedure](../../../tests/browser/README.md#composed-conversation-layout-acceptance).

### Case conversation updates

Overview shows authorized Case notices with links to the exact conversation.
The notice list rechecks the current viewer and case grant before displaying a
result. Flags for display and delivery have separate activation requirements.
Use the [Case guide](../tax-filing-cases/README.md#staff-assignment-and-client-reply-alerts)
for producers and delivery.

### Desktop notifications

Eligible General Support staff can opt in through **My account → Desktop
notifications**. The registration belongs to the current sign-in. A generic
notification opens Work, where normal Staff sign-in and admission apply.
See the [Support notice and device-check guide](../general-support/README.md#staff-email-next-actions-and-desktop-notifications).

## Staff session controls

Create `createStaffSessionHttpPort()` and `createStaffSessionController(port,
{onConceal})` in the client host. Pass the controller, `staffSessionLabels[locale]`
and `onReauthenticate` to `StaffSessionPanel`. The callback starts the existing
native full sign-in flow. Only staff `active` and `warning` states admit protected
content. Wait for fresh server admission and refreshed data before restoring it.

Conceal the workspace and invalidate pending reads synchronously. Keep the
panel mounted for eligible staff, set `enabled={false}` for other hosts, call
`invalidate()` on an account change, and `dispose()` when discarding the host.
For same-account rotation, conceal and read again. Only a server-confirmed
new sign-in group supersedes an uncertain lock on the previous group.

The server sets a 15-minute Staff idle limit and a 30-minute Admin idle limit.
The warning opens two minutes before idle lock. The eight-hour maximum starts
at sign-in. The controller checks the server on local expiry and reconciles lost
lock responses before revealing protected content.

The session panel listens for trusted input in the visible workspace. The
controller can retain recent input while a request is busy or a 30-second
renewal interval is running. A fresh response must confirm the same active
sign-in before that input can renew it. Polling and autosave do not count as
activity. Tabs share the server deadline, and a routine renewal does not reload
the other tabs. The empty cross-tab `changed` hint still prompts a current
check for an explicit Keep working, lock or Auth change. Staff Workspace also
rechecks on hidden-tab return and skips focus-only reads.
The reauthentication dialog suspends when hidden without cancelling the native
challenge. Explicit Close cancels the visible intent. A result received while
hidden waits for foreground admission.

The HTTP adapter uses same-origin status, activity and lock endpoints with safe
server-issued group and revision fields. See the [server contract](../../server/staff-workspace/README.md#session-control-transport).
Use the paired Staff session labels. Swahili is pending native review.

## Submitted intake review

Open **Cases sent for review** from Work and select a saved submission. Its
answers, rule and mapping versions, and receipt metadata stay frozen. Reading
the submission requires its own grant. Opening the linked conversation
requires current conversation access. See the [Account Intake guide](../../../README.md#normal-intake-submissions-and-staff-review).

<a id="synthetic-w-2-value-review--november-25-local-integration"></a>

Under the separately granted preparation route, **Review W-2 values** uses
the exact form and ordered upload versions in the saved package. **Start
preparing** requires explicit confirmation and closes Client editing only
after the matching receipt. A current admission status alone cannot confirm
an uncertain command. Check, Correct, or Approve the whole form only with
current authority and preview safety evidence. Open **View source** from Check
or Correct to compare the saved W-2. Checked PNG pages render inside the
workspace for uploaded PDFs and images. Use actual-size view to read detail.
Eligible saved primary 1099s have the same viewer in **Files received**. An
active assignment and exact preview grant are required. The viewer does not
serve upload originals. Original export requires separate founder custodian
authority and recent verification under the [document access requirements](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#63-documents-for-r1-and-staff-review-in-r2).
**Save correction** requires a reason and
records a new review revision. The [Case review contract](../tax-filing-cases/README.md#reviewed-preparation-facts)
owns the Admin and senior approval rules. The [current local review status](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
records the open ordinary Admin acceptance.

In the configured fictional original-export case, **Files received** offers
**Download original file** only for versions the server authorizes for the
current custodian. Choose an allowed purpose and enter a reason. If verification
is older than 15 minutes, sign in again. Confirmation reopens for that version
only after the same Admin returns and the server still offers the file. Enter
a fresh reason and confirm. The Case service checks custody, grant, version
and verification and records the authorization before returning the original.
**View checked copy** uses embedded checked pages.

The opt-in `JAMBO_STAFF_FACTS_BROWSER=1 pnpm test staff workspace` passed 137
checks with the local processor and disposable PostgreSQL. Native password and
authenticator sign-in in English on desktop returned to the selected file.
Withdrawal during sign-in in the 390 px Swahili view left the download closed
and a direct request was refused without reading the file or recording another
authorization. One confirmed download matched the saved receipt in 80 ms.
Download p95, physical devices and the regular app are pending. The fixture
closed. [Browser and cleanup results](../../../../../docs/output/.tmp/staff-original-download-return-x0qg4dea/verification.json)

For an eligible checked W-2 page, **Request a replacement page** asks for an
instruction and waits for the Case receipt. While the review stays open,
an uncertain response can be retried with the same page, reason and request ID.
The client sends the checked replacement, then Staff reopens that saved package
to check and approve the new version. This needs the Case migration and the
assigned preparer's replacement permission.

### Saved submission and manual preparation

Use the Staff worksheet to read one saved submission in place. Short field
labels keep household answers, employer records, jobs and 1099s grouped with
the right person. On a joint submission, use the Primary taxpayer and Spouse
links to open each person's income section. The sent files stay in their
saved order and show whose file it is and who uploaded it. The same worksheet
keeps unresolved questions and the saved version in view. Use the authorized
checked copies and current reviewed values for manual TaxSlayer ProWeb entry.
When a saved submission includes dependents, select a person from the worksheet
contents to open their card. Each card retains the actual saved answers and
distinguishes unanswered fields, uncertainty and zero. These are client-reported
details. A tax ID number remains unavailable because the saved dependent record
has no protected identifier or verification data. See the
[dependent evidence plan](../../../../../docs/JAMBO_MVP_LIVING_GUIDE.md#document-first-dependent-capture).
Set `JAMBO_STAFF_DEPENDENT_BROWSER=1` on `pnpm test staff workspace-intake`
to exercise the fictional dependent cards with Chrome at phone and desktop sizes.
**Attachments** keeps saved files and files received through a private request
in one list. The Staff reader needs separate permission to open a checked
copy. **Request files** appears only when Case offers it for the exact saved
submission. The requested file count tracks receipt of files. The Staff check
and the saved Send receipt remain separate. Where Case reports an email issue,
the saved worksheet shows whether sending failed or is unconfirmed.
On the ordinary worksheet, the **Request a replacement page** action opens
inside the checked-page viewer when Case offers the exact selected W-2 page.
It retains the original document and Send. The request uses the saved Review
token, and an uncertain response retries the same request and instruction.
The workspace does not calculate tax, deductions or a payout. The
`pnpm test staff workspace-intake` check covers the
worksheet and its saved records. `pnpm test account intake` checks the shared
reader with the Client question labels.
Set `JAMBO_STAFF_ATTACHMENTS_BROWSER=1` for the 820 px checked-attachment case
in the Staff selection and use `JAMBO_STAFF_ATTACHMENTS_BROWSER_LOCALE=sw`
for the Swahili route. It needs disposable PostgreSQL and the current trusted
profile at `JAMBO_DOCUMENT_PROCESSOR_PROFILE`. Reuse the native fixture's
isolated profile override when the test profile differs from the running app.

### Prepared return review

In the local preparation pilot, open the exact saved submission for a configured
case and select **Prepared return**. Enter the federal result, each applicable
state result, and the agreed fee separately. Unknown amounts remain distinct
from zero. Keep the fee separate from the tax results while the payment choice
is open.
The service supplies the available file versions and permitted actions. A
review decision uses the current saved version and keeps its correction reason.
After an uncertain result, retry the same action. The screen reloads the saved
return after a matching receipt. The `pnpm test staff workspace` check covers
submission matching, access changes and receipt verification. The joined
browser check still needs a configured case, admitted files and return access.

In the isolated local filing rehearsal, open the exact saved submission and
select **View filing evidence**. Filing operators can open this section with
the current grant for their jurisdiction. If filing opens and the worksheet
read was denied, the page shows **Filing evidence** and focuses the
jurisdiction selector. If neither opens, the submission denial stays visible.
Preparation access is separate.
The server supplies the evidence each actor can record. An individually
authorized founder can record a transmission and its verified acknowledgment.
Other members use the actions their own current grants permit. The state
retry stays linked to its prior attempt. For an approved office return,
**View fee invoice** shows the invoice and its current status. **Record issued
invoice** and **Record verified settlement** appear only for the corresponding
exact server evidence offer. The confirmed receipt and refreshed invoice
must agree before the view reports a saved result. An unresolved or missing
payment evidence offer leaves the action unavailable.

Use `JAMBO_STAFF_FOLIO_BROWSER=1 pnpm test staff workspace-intake` for the
bilingual Folio and Focus component check. For the connected case, use
`JAMBO_CASE_STAFF_CONTROLS=1 JAMBO_STAFF_FOLIO_NATIVE=1 pnpm test staff workspace-intake`
with the existing [Case fixture](../tax-filing-cases/README.md#manual-filing-and-preparation-fee-evidence),
local PostgreSQL, Poppler and Chrome. The fixture restores the fictional joint
receipt. The founder records the supplied invoice and settlement evidence,
then requests the checked W-2 page. The test verifies the original receipt,
the three recorded actions, denial after Lock now and warm view timings.
The [Staff result](../../../../../docs/output/.tmp/staff-folio-native-lMbk92/result.json)
records 20 warm opens per view and their timing. No provider account is needed.

The existing `renders authorized return evidence` Staff browser check uses
`JAMBO_STAFF_RETURN_EVIDENCE_BROWSER=1`. Set
`JAMBO_STAFF_NATIVE_FILING_MANIFEST` to the private fixture handoff to exercise
the real local routes. Use the existing Case rehearsal fixture with separate
filing actors and the normal restricted Web role. Keep that manifest and
its fictional sessions inside the disposable run. The
[focused December 11 visual check](../../../../../docs/output/.tmp/staff-ux-audit-2026-12-11/after-focus.log)
used fictional replies and verified the filing-only view at 820 px English
and 390 px Swahili, plus a refusal of both views. It does not establish warm
p95, physical-device, or screen-reader acceptance.

### Preparation pickup pilot

The disposable fixture opens Preparation in the existing Staff shell. The
queue shows permitted work, current assignments, and pending approvals.
When a pickup is confirmed, select **Work** on your assignment under
**My work**. For an ordinary Intake assignment, the link opens the exact
Send receipt for that case. The worksheet checks current Staff access.
Joining, taking over, and reassigning have distinct permissions. The
[Case pickup rehearsal](../tax-filing-cases/README.md#preparation-pickup-rehearsal)
and [readiness record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-pickup-pilot)
cover the pilot. The [directory record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-access-directory-pilot)
covers scoped preparation access.

For the saved fictional case, run
`JAMBO_STAFF_PICKUP_RECEIPT_REPLAY=run-4ivty0 pnpm test staff workspace-intake-saved-receipt`.
The browser replay follows the Work link using the recorded receipt and file
identifiers. It needs the local Account test report and Chrome.
Set `JAMBO_STAFF_PICKUP_NATIVE=in-app` to use disposable PostgreSQL and the
real Staff handlers. Open the printed loopback entry in Codex, use **Work**
after pickup, and confirm the original receipt before closing the fixture.
For the checked W-2 preview, set `JAMBO_STAFF_PICKUP_NATIVE=1` and
`JAMBO_STAFF_PICKUP_PREVIEW_CHECK=1` on the same command. With disposable
PostgreSQL and Poppler installed, Chrome opens the page regenerated from the
matching fictional PDF and checks denial after the preview grant is withdrawn.
Use `JAMBO_STAFF_PICKUP_NATIVE=in-app` with the preview option to inspect the
same checked page in Codex. `JAMBO_STAFF_PICKUP_INSPECT=1` waits for an explicit
finish after the first checked page opens. The regular Staff session rules
still apply.
[Original receipt check](../../../../../docs/output/.tmp/staff-handoff-2026-12-06/verification.json)

The native fixture uses
`JAMBO_ACCOUNT_ORDINARY_STAFF_HANDOFF=in-app pnpm test account browser-guided-intake`.
In Codex, **Pick up case** moved one fictional Texas joint case to **My work**.
**Work** opened its exact Send receipt and checked W-2 in the same Staff
session. One first open took 2.13 seconds, including the development build
and browser automation overhead. Warm p95 remains unmeasured. The
disposable app, worker and database closed.
[Codex in-app result](../../../../../docs/output/.tmp/account-browser/run-3zCXeQ/review.json)

## Original email status and manual controls — backlog

**Administration → Case email** shows an access-checked disconnected state
until the durable mailbox grant, status, and action service is available.
Synthetic checks exercise the planned scoped controls. Original downloads
require separate custodian authority and recent native verification.
The [Case plan](../tax-filing-cases/README.md#original-email-preservation-and-admin-controls)
owns capture, integrity verification, admission, and retention.

## Verification

Use the existing menu from the repository root with both queue notice flags
off. Native and browser prerequisites are in the
[database](../../../tests/database/README.md) and [browser](../../../tests/browser/README.md) guides.

| Command | Coverage |
| --- | --- |
| `pnpm test staff workspace` and `pnpm test staff workspace-http` | Workspace shell, input listeners, and mounted API guards. |
| `pnpm test staff workspace-db` | Native services, provisioning, and runtime profile with disposable PostgreSQL. |
| `pnpm test staff workspace-intake` | Saved submissions and Staff review presentation. |
| `pnpm test staff session-controller` and `pnpm test staff session-http` | Deferred input, shared deadlines, concealment, lock races, and safe transport. |
| `pnpm test staff case-list` and `pnpm test staff case-detail` | Conversation route integration. |
| `pnpm test cases preparation-pickup` | Pilot assignment, approval, and expiry checks. |

Run `pnpm --filter @jambo-finance/web typecheck` and scoped ESLint for
`src/features/staff-session` and `tests/browser/staff.test.mjs` when changing
session controls. The controller and HTTP checks use local doubles. Use the
browser and database guides for rendering and native admission evidence.

<a id="native-browser-acceptance--november-24"></a>
<a id="combined-browser-verification"></a>

The [execution board](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
links the current results. See the local [verification record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#case-and-staff-verification-record)
for dated native and synthetic evidence.

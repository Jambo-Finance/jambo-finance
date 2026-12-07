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
current authority and preview safety evidence. The [Case review contract](../tax-filing-cases/README.md#reviewed-preparation-facts)
owns the Admin and senior approval rules. The [current local review status](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
records the open ordinary Admin acceptance.

### Preparation pickup pilot

The disposable fixture opens Preparation in the existing Staff shell. The
queue shows permitted work, current assignments, and pending approvals.
Joining, taking over, and reassigning have distinct permissions. The
[Case pickup rehearsal](../tax-filing-cases/README.md#preparation-pickup-rehearsal)
and [readiness record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-pickup-pilot)
cover the pilot. The [directory record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-access-directory-pilot)
covers scoped preparation access.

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

# Tax Filing Case Support & Administration

Case services own guided Intake, filing-case conversations, preparation
assignment, and protected review. They run inside Client Dashboard and Staff
Workspace. General customer and account tickets use [General Support](../general-support/README.md).

## Routes

| Route after locale | Purpose |
| --- | --- |
| `/dashboard/tax-filing-cases/[caseId]/intake` | Open the Client's own draft and continue Intake. |
| `/dashboard/tax-filing-cases/[caseId]/conversation` | Read and reply in the Client's case conversation. |
| `/staff/work/conversations` and `/staff/work/conversations/[caseId]` | Browse authorized cases or open one from a direct link. |
| `/staff/work/intake/[caseId]` | Open an admitted saved submission and select a form for review. |
| `/staff/work/preparation` | Open the preparation queue in the enabled local pilot. |

Use the [Web quick start](../../../README.md#commands) for prerequisites and the
[Staff Workspace guide](../staff-workspace/README.md) for the shared shell.

## The backend is retained

The server services in [tax-filing-cases](../../server/tax-filing-cases/) own
admission, case grants, transactions, and audit records. The browser checks the
current viewer, request epoch, and case before accepting a response. It
conceals protected content on access loss and rechecks access on tab return.
An uncertain write keeps its exact request identity and payload within the
current sign-in. Once acknowledged, a failed refresh offers a read retry.

### Named support roster and founder-only picker data

Conversation assignments allow support participation. Preparation, document
preview, form approval, and export each require separate authority. The Staff
picker uses full account IDs, disambiguates matching display names, and only
loads when the current permission allows it.

### Local guided intake persistence

The guided service retains stable source IDs and exact receipts alongside
versioned answers. Pristine drafts can initialize guided state once. Missing
state after guided history exists fails closed. Save and Send check current
access, revision, and request identity before returning a durable receipt.
An immutable submission survives later edits. Use the [Account Intake guide](../../../README.md#normal-intake-submissions-and-staff-review)
for the user workflow and the [repair receipt](../../../../../docs/output/.tmp/guided-intake-repair-2026-11-23/verification.json)
in the local reference pack for the dated 16-check result.

<a id="synthetic-document-safety-and-reviewed-facts--november25"></a>
### Reviewed preparation facts

A received upload attests to stored bytes. Checked previews require a current
safety result and exact-version authorization. Staff selects a W-2 from the
saved submission and reviews its ordered pages. Changed sources or expired
evidence invalidate review authority. See the [Staff workflow](../staff-workspace/README.md#submitted-intake-review)
and [document security policy](../../../../../docs/architecture/ARCHITECTURE.md#5-document-security-and-processing).

The selected package and explicit preparation confirmation bind consent,
assignment, native session, and current checks. Confirming **Start preparing**
closes Client Intake editing. The admitted Admin may approve their own checked
work under the selected policy. The enrolled senior path keeps its separate
eligibility and approval rules. Unknown, unreadable, or conflicting values block
approval. Positive ordinary-app Admin acceptance remains open. See the [local
integration record](../../../../../docs/output/.tmp/secure-upload-review-2026-11-25/execution.json).

## Incoming email replies — local preparation

### Original email preservation and Admin controls

[Case Mailbox](../../../../../packages/case-mailbox/) owns bounded Lark capture,
exact original custody, and retained proof. The Case service requires a
trusted reference, verified sender evidence, current participant access, and
a valid mailbox fence. It commits a message with its provenance before
advancing the mailbox cursor. Ambiguous or unsupported input stays in review.
The [Case email Admin controls](../staff-workspace/README.md#original-email-status-and-manual-controls--backlog)
return an access-checked disconnected state pending the durable service.
Incoming import and both shared alerts stay off. The original delivery stays held.
See the [local operating plan](../../../../../docs/architecture/ARCHITECTURE.md#d-063-mailbox-scopes-and-write-handoff)
the local [operating proposals](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#case-mailbox-operating-proposals), and the [release record](../../../../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#incoming-original-operating-choices-november-21).

### Shared mailbox alert for new Case support

Migration [0018](../../../migrations/0018_case_support_queue_notice.sql) owns
the separately enabled first Case support queue notice. See the [local handoff](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#case-support-queue-notice).

### Staff assignment and client-reply alerts

Case writes the scoped Staff notice with the domain action. Email delivery has
a separate flag, verifies the recipient and current grant, and rechecks delivery
eligibility through the worker. See the [migration guide](../../../migrations/README.md#case-assignment-and-client-reply-notices)
and [worker configuration](../../../../worker/README.md).

## Verification

From the repository root with the workspace installed, use `pnpm test --menu`
or a named section. Native cases require the [disposable PostgreSQL fixture](../../../tests/database/README.md).
Keep both queue notice flags off for local exercises. Browser fixtures use
synthetic data and the [browser review instructions](../../../tests/browser/README.md).

| Command | Coverage |
| --- | --- |
| `pnpm test staff case-list` and `pnpm test staff case-detail` | Staff list, direct links, conversation UI, and access changes. |
| `pnpm test account case-conversation` and `pnpm test cases http` | Client UI and Case handler contracts. |
| `pnpm test cases conversation-facade`, `staff-route`, or `account-route` | Mounted and native Case service boundaries. |
| `pnpm test cases guided-intake` and `pnpm test account intake-submissions` | Retained Intake state and exact saved submissions. |
| `pnpm test cases documents` and `pnpm test cases reviewed-facts` | Safe preview and current form review authority. |
| `pnpm test cases notifications` | Mailbox and notice checks with controlled fixtures. |
| `pnpm test cases conversation-preview` and `pnpm test cases browser-quiet-refresh` | Synthetic preview and the opt-in native refresh exercise. |

### Preparation pickup rehearsal

Use `pnpm test cases preparation-pickup` with the owned PostgreSQL fixture
for pickup, capacity, approval, expiry, and retry. The [D-019 requirements](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#preparation-pickup-and-approval)
own the role and approval policy.

#### Admin preparation handoff

Join keeps the current preparer responsible. A permitted takeover requires
current senior eligibility and capacity. A junior reassignment reserves the
recipient's slot and awaits the designated Admin. After approval the new
assignment, former history, and receipt commit together. See the [pilot handoff](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-pickup-pilot).

<a id="november-15-2026--staff-case-desk-with-a-full-first-page"></a>
<a id="november-15-2026--staff-case-direct-open-follow-up"></a>

The local [performance record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#application-performance-staff-case-read)
links distinct dated Case measurements and their limits.
See the local [verification record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#case-and-staff-verification-record)
for dated evidence.

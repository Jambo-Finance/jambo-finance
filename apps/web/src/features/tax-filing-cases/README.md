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

Two 1099s retain separate saved form IDs and business links, even when their
type or payer looks alike. The display number comes from that saved person's
form list; it is not the file's W-2 numbering field. The sent package preserves
the exact ordered file versions, answers and links. An assigned preparer can
open a checked primary 1099 only with the saved-package and separate
version-preview permissions. This adds no original download, 1099 calculation,
or 1099 replacement operation. See the [December 6 joined proof](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/1099-preview/verification.json)
for its current result; `pnpm test cases documents` is the existing check.

#### Joint Send and spouse access

Joint Send requires an affirmative joint agreement and the applicable answers
for both people. No and Not sure stay saved and continue to block a new Send.
Case Support and the exact receipt for a previous Send are still available to
their authorized viewers.

<a id="before-joint-review"></a>
**Before joint Review.** The server-only `readOwnJointReadiness` check on
the selected ordinary runtime returns the owner, case, draft revision and
`ready`. It compares the current protected record with the approved rule,
each required person's engagement and consent receipts, and both adults'
separate identity decisions and permissions. Missing or changed evidence
cannot authorize Review. This check makes no selection or write and changes
no controls. Editing and checked documents retain their own access checks.

In `pnpm test cases guided-intake`, the [joint draft evidence check](../../../tests/database/tax-filing-case-services.test.mjs)
reproduced a setup that let one spouse's agreement satisfy joint Review.
The December 16 fix requires both spouses in the service agreement, in
either order. Separate consent keeps its own scope. The focused check
passed with simulated records and sessions, including missing evidence,
changed terms or draft, withdrawal and the wrong person. It did not run
a database, browser or identity service.

For individual clicks, designate who records and withdraws each signed-in
adult's separate acceptance before upload. The current Case record holds
the combined references for one draft. It cannot retain independent pending
choices. Recheck current permission for the final draft and files. A spouse
invitation, a joint filing answer and a fee acceptance each serve other purposes.

The ordinary Review and Send command binds the approved 2026 Texas joint
rule, the checked primary W-2 and current Client access to separate
engagement, disclosure and per-taxpayer identity evidence. Run
`pnpm test cases review-send-checkout-mail` on disposable PostgreSQL. The
fixture supplies the prior assignment and price decisions. It verifies that
a missing accepted offer blocks the draft before supplying those decisions.
The fictional case refused withdrawn spouse authority before Send, then saved
and reopened the same receipt for the Client and assigned Staff. Staff
approved its exact return. The real queue and restricted worker captured
one email, and its link opened the same Client case and approved PDF.
The fictional $150 invoice stayed pending until separately verified
settlement. The restricted Mail catalog check passed and all resources
closed. Live Review and Send still require the qualified rule, approved
terms and assents, and the Identity-owned evidence inputs. This joined
check used native handlers and fake delivery, storage and checkout. Browser
p95 and live providers remain unverified. [Joined result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-e535oa1i/settlement.json)

On a new draft, Review now saves one exact approved rule selection under the
Case lock, after checking files and current authority. A repeated Review
reuses its selection and token. Send requires that saved selection. The
focused native check also found the saved package in the authorized Staff
list and detail, refused the wrong office, and removed access when
preparation consent withdrew.
[Rule adoption and Staff scope result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-ordinary-review-cCXcMc/check.log)

**Ordinary Send and Staff pickup.** The mounted Intake route selects a durable
approval using `JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID`. The approved rule,
current engagement and disclosure receipts, and separate permitted identity
evidence for both taxpayers must match the exact Case. Send saves the receipt
and Staff handoff together and advances the Case to `READY_FOR_STAFF`. An authorized
founder or qualified senior with a current case review grant can pick it up and
open the same saved package. That assignment starts Staff review. Starting
manual preparation still requires the separate human completeness decision.
The qualified Texas rule and live authority evidence are pending.
[Rule review packet](../../../../../docs/JAMBO_MVP_LIVING_GUIDE.md#texas-joint-rule-review)

The assigned preparer can confirm intake completeness once for the exact
saved Send and its required checked files. Migration 0048 adds the action
to the existing preparation ledger. In disposable PostgreSQL, the mounted
handler recorded one confirmation for the reconstructed Texas joint
revision 9 receipt and advanced the Case to `READY_FOR_MANUAL_PREP`. Exact
retry returned the saved decision. Different Staff, stale input and
withdrawn Case authority were refused. The Send, file, and assignment
stayed intact. The native test used fictional saved safety metadata.
Set `JAMBO_CASE_ORDINARY_PREPARATION_ELIGIBILITY=1` for the existing
`cases preparation-pickup` suite with the local `run-4ivty0` report.
[Focused completeness check](../../../../../docs/output/.tmp/ordinary-completeness-pKItf4/check.log)

The actual production-mode Next app served the ordinary Staff route with
native password and authenticator sign-in over private HTTPS and a disposable
PostgreSQL connection with verified TLS. The assigned senior's eligibility
read returned 200 on the reconstructed Texas joint revision 9 receipt, with
Start closed. Start returned 403 before withdrawal, and eligibility returned
403 after Case authority was withdrawn. The receipt, checked file, assignment
and workflow matched before and after, with zero preparation actions.
This was a direct API check with no fixture bridge, upload, or new Send.
The existing bridged regression remains available in `cases preparation-pickup`
with `JAMBO_CASE_ORDINARY_PREPARATION_NEXT_READ=1`.
[Actual Next result](../../../../../docs/output/.tmp/ordinary-preparation-actual-next-chAAPh/result.json)

Use `JAMBO_JOINT_BROWSER=development-populated pnpm test cases preparation-quoted-return`
for the saved fictional Texas receipt on disposable PostgreSQL. Add
`JAMBO_CASE_FOUNDER_PREPARER=1` to exercise a direct founder offer. Both
checks require the local fictional receipt and the matching W-2. Each check
refuses a different amount or a later offer without fresh acceptance.

**Start preparing requires an accepted offer.** After confirming completeness,
an assigned founder sends the price and terms directly to the named payer.
A Staff preparer's proposal needs a separate founder's approval first.
The same rule applies to revisions. Each change needs fresh payer acceptance.
Invoicing, payment, signing and filing remain separate.

The [quote model](../../server/tax-filing-cases/preparation-quote-model.ts)
and [Case service](../../server/tax-filing-cases/preparation-quote.ts) bind
the offer to the saved submission, assignment, completeness decision and
payer. Under the Case lock, the service rechecks current authority, terms
and the latest offer. [Quote history](../../../migrations/README.md#preparation-quote-history)
keeps the Staff approval chain from 0049. With 0052, acceptance can also
point directly to the assigned founder's `founder-offer`. The case and
original release must name the same primary and backup. Only the assigned
founder needs to act on a direct offer.

Run `JAMBO_CASE_PREPARATION_QUOTE_HISTORY=1 pnpm test cases preparation-pickup`
with the archived `run-4ivty0` report and disposable PostgreSQL. The fictional
Texas case retained six decisions across $150 and $175 offers. Exact retries
matched. The checks refused self-approval, a different payer, stale evidence
and withdrawn access. The service also refused missing policy, a different
case and changed terms before opening a session.

<a id="preparation-terms-and-start"></a>
**Terms and saved Start.** Before the first price, `readStaffPreparationQuote`
returns `currentTerms` with the text, ID and SHA-256. Each proposal must
include the displayed `expectedTermsId` and `expectedTermsSha256`. Older
worksheets need to reload. Payer and founder approval reads are unchanged.
After Start, `readFactsAdmission` returns `preparation-started` and the
original `startReceipt` with another Start disabled.

`JAMBO_CASE_PREPARATION_QUOTE_START=1 pnpm test cases preparation-quote-start`
passed on December 16 (1/1) with the saved revision 9 Texas receipt. The
protected Staff and Account routes refused missing or changed terms, even
when the text changed during a database lock wait. A founder approved the
Staff proposal before the payer could see and accept $150. Early Start and
the wrong payer failed. Retry and reload matched the single saved Start.
A different preparer, wrong W-2 version, changed terms or pending file
blocked recovery. The Send and checked version stayed intact. The fixture
used native sessions, fictional terms and a simulated release-ready setting.
It removed the private PostgreSQL directory. No browser timing or hosted
access was part of this check.

<a id="quoted-return-check"></a>
**From pickup to a priced draft.** Run `pnpm test cases preparation-quoted-return`
with the same archive and disposable PostgreSQL. The [return service](../../server/tax-filing-cases/reviewed-return.ts)
checks the price at save, submission for review and approval. It follows
Start to the payer's acceptance and the exact authorized offer. A different
submission cannot inherit a price by case ID alone.

On December 16 the restored revision 9 check passed through pickup, the
$150 offer, approval, acceptance, Start and one saved draft. The other spouse
could not read the price. A one-cent increase succeeded before the fix.
Afterward, changed and empty prices failed and retry kept the same draft.
The receipt and W-2 matched. Both shared PDFs omitted the price and kept
the $1,000 sample refund. The archive lacks printed wages. The fixture
supplies figures, adult evidence, checked-file metadata and local storage.
The separate approval and captured-mail check above also passed. Both
temporary databases were removed. Neither check measures browser speed.

**Price history after a W-2 correction.** With the same archive and a
private, disposable PostgreSQL instance, run
`JAMBO_CASE_SAVED_W2_PRICE=1 pnpm test cases preparation-quoted-return`.
The December 16 check passed (1/1). The [assigned senior's history check](../../server/tax-filing-cases/preparation-quote.ts#L385)
traced the corrected one-page Texas W-2 to the original Send, completeness
decision, founder approval, named payer's acceptance and single Start.
It refused the old or unrelated receipt, a changed review token, file,
assignment or terms, another senior, a duplicate Start and withdrawn access.
Both receipts, the assignment and the offer history stayed intact.

The fixture reconstructed the correction and decisions alongside the archived
revision 9 identifiers. It used fictional checked-file records and native
sessions. No browser, new upload, Send or preview permission was involved.
The database was removed. The return price check refused the original $150
on the corrected receipt. Reuse stays blocked pending a decision on whether
the original offer covers a same-employer correction with no other changes.

Monorepo owns migration 0047. The frozen declaration is
[`tax-filing-case-ordinary-intake-authority.ts`](../../database/tax-filing-case-ordinary-intake-authority.ts),
SHA-256 `a9836577932603e706f42b25028aa482b391b051b5721a852c126c6c6f933e20`.
The mounted paths need these additions to the existing restricted Web
profiles.

| Table | Additional Web rights |
| --- | --- |
| `tax_filing_case_intake_release_approval` | Select `id, revision, scope_key, profile, profile_sha256, primary_approver_id, backup_approver_id, operations_user_id, starts_at, expires_at, revoked_at` |
| `tax_filing_case_intake_case_authority` | Select `id, tax_filing_case_id, approval_id, approval_revision, scope_sha256, evidence, starts_at, expires_at, revoked_at` |
| `tax_filing_case_intake_staff_handoff` | Select and insert `tax_filing_case_id, submission_id, case_authority_id, authority_sha256` |
| `tax_filing_preparation_case` | Insert `case_id, scope_key, review_mode, consent_current, readiness_current, primary_approver_id, backup_approver_id, operations_user_id` |
| `tax_filing_preparation_pickup` | Insert `id, case_id, worker_id, worker_revision, state, requested_at, decided_at` |
| `tax_filing_preparation_action` | Insert `actor_user_id, actor_session_id, request_id, operation, input_id, pickup_id, occurred_at` |
| `tax_filing_case` | Update `workflow_state, revision, updated_at` |

Use the `ordinaryIntakeStaffHandoff` option with the existing Web Intake
submission and document profiles. Approval and case evidence stay under
separate operator custody. Live activation requires an evidence owner that
withdraws the exact Case authority under the Case lock when an underlying
consent or identity decision changes.

The single joined check is
`JAMBO_ACCOUNT_ORDINARY_STAFF_HANDOFF=1 pnpm test account browser-guided-intake`
with 0047 installed on disposable PostgreSQL and a current signed scanner
profile. The December 11 run passed with one fictional Texas joint Case. The
saved W-2 woke the isolated document worker and the exact stored version
passed the file check. Ordinary Review and Send saved one receipt. Exact
Send replay and a browser reload returned that receipt. Pickup used the
protected Staff route, and the assigned Staff viewer opened the same
submission and file in the browser worksheet. The run reported no browser
errors, external requests, or source changes. The isolated app, worker and
database were closed.

The run measured 43 ms from saved upload to visible receipt, 119 ms to
worker claim, 20.23 s from claim to checked, 143 ms from Send to visible
confirmation, and 2.46 s from the Staff Work row to the exact worksheet.
The Staff sample exceeded two seconds. Warm p95 remains unmeasured.
[Joined browser evidence](../../../../../docs/output/.tmp/account-browser/run-PQUP46/review.json)

With `JAMBO_ACCOUNT_ORDINARY_STAFF_HANDOFF=in-app`, the same named check
verified the actual **Pick up case** click in Codex. The exact fictional
case appeared under Available cases, then under My work after assignment.
The **Work** link now opens the exact saved receipt and checked W-2 row for
that assignment in the same signed Staff session. The archived Texas replay
in Codex reopened the original revision 9 receipt and matching W-2 version
from reconstructed saved records, with no Client upload or Send. The saved
rows stayed unchanged. Warm p95 remains unmeasured.
[Staff Pickup and Work verification](../staff-workspace/README.md#preparation-pickup-pilot)

Ordinary assigned Staff can open **View checked copy** on the saved W-2 row.
The route checks the exact saved package, current assignment, Intake review
grant and file-version preview grant before and after reading the private
image. Each replacement needs its own preview grant.
The isolated Chrome check used the original revision 9 receipt and a page
regenerated from the matching fictional W-2 PDF. The image opened in 174 ms
in one sample. A wrong version and a revoked preview grant each returned
HTTP 403 with zero image bytes. Warm p95 remains unmeasured.
[Checked-copy browser result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-e6qewmg3/saved-w2-preview-real-staff.log#L79)

#### Checked uploads for new accounts

The private ordinary worker entry `runOrdinaryDocumentRecheck` takes the
saved case, version, expired attempt, source hash and source-binding hash.
It uses the selected release worker's private custody and pinned scanner
profile. The processor checks that the new definitions are current and newer
than the expired result. It appends one result under the existing attempt
limit. It checks the current version under the Case lock before and after
reading and scanning, and leaves the original receipt and upload job intact.

The focused **Document safety and preview** test passed on disposable
PostgreSQL with the existing processor rights and fictional scanner and
storage responses. It kept the exact receipt, reused the saved result on
retry, and refused old definitions, a changed binding and a version
superseded during the check. The fixture closed. The separate automatic S3
proof needs an approved fictional target with versioned S3/KMS custody,
the restricted queue and processor logins, and fresh signed definitions for
the selected worker. No real storage or scanner check ran for this change.
[Focused recovery check](../../../../../docs/output/.tmp/ordinary-document-recheck-1vo91Z/focused-check.log)

Migration 0044 adds the private release storage location. The upload and
worker use separate verified workload roles. They check the exact bucket
owner, encryption key, object version, size and file hash. The checked-file
route requires the original Intake creation and the current named Client's
access to that draft. The [fresh-account browser check](../../../../../docs/output/.tmp/account-browser/run-xcAzDk/review.json)
went through native signup and Dashboard Start, saved one checked W-2 under
fake S3 custody and reopened its exact receipt. It stopped before ordinary
Review and Send. The separate [development S3 result](#private-development-storage-setup)
already covers exact-version checked upload, preview and page replacement.
The December 16 temporary-access check passed all eight Web/scanner
scenarios (11 test entries). Renewed access reads the same stored version;
wrong roles, refused access and expiry stop the read. Interrupted identity
lookups and partial responses allow an exact retry, with response cleanup
checked directly. This uses the existing fictional storage, with no database
or network. From the repository root, select only this case in the
**Document safety and preview** section:

```sh
pnpm --filter @jambo-finance/web exec node --test --test-name-pattern 'release storage temporary access' tests/database/tax-filing-case-services.test.mjs
```

The December 16 `release storage recovery` check passed all three scenarios
(4 test entries) on its own PostgreSQL 17.12 cluster, with fictional S3 and
a controlled processor. An unsignaled job remained durable, reconciliation
kept one job, and replay reused its saved result without rescanning. A page
published before interruption stayed unavailable until the exact attempt
recovered. Replacement refused the earlier checked selection and preserved
both original receipts. The queue, database, socket/data directory and
temporary storage closed and were removed. The run explicitly fetched the
job; automatic timed pickup retains the existing
[missed-wake evidence](../../../../../apps/worker/README.md#optional-case-document-processing).
Use the approved local fixture window with existing PostgreSQL server tools.
Run outside the macOS sandbox so PostgreSQL can allocate shared memory.

```sh
pnpm --filter @jambo-finance/web exec node --test --test-name-pattern 'release storage recovery' tests/database/tax-filing-case-services.test.mjs
```

The December 17 Case checks passed with temporary PostgreSQL and fictional
storage. The hosted worker found one missing job behind 26 older disk
versions. Local and wrong-store attempts, retries and a wrong-store replay
were denied. The selected worker scanned once. The expired-file check kept
the original receipt and also refused another store. Both databases and
temporary files closed. Only the unused allocation from this run's failed
initialization was removed. Before activation, register the separate
[hosted queue](../../../../../apps/worker/README.md#optional-case-document-processing)
and check for older jobs under the wrong name. The first real automatic S3
upload through checked preview, independent restore and warm p95 remain open.

<a id="linux-scanner-refresh"></a>
#### Linux scanner updates

Leaseweb owns the hourly [FreshClam](https://docs.clamav.net/manual/Usage/SignatureManagement.html)
check outside the app, with no customer files or database access. Stage
only the full `daily`, `main` and `bytecode` CVD files and their three
versioned `.cvd.sign` files under `/run/jambo-scanner-check/signatures`.
Keep the running volume read-only. Respect publisher retry delays.

Run [prepareLinuxScannerRefresh](../../server/tax-filing-cases/document-processor-node.ts)
offline in the selected Linux x86-64 image. Pass the published `registryDigest`
and local `imageId` (both `sha256:…`), the approved `inventory` JSON bytes
and independent `inventorySha256`. The inventory binds both identifiers,
`sigtoolSha256` and the installed tool `profile` without signatures. Supply
`previous` from the last installed receipt, or `null` on first install.
An unchanged set keeps its expiry. For a candidate, save the returned
`profileJson` and `receiptJson` bytes unchanged as `profile.json` and
`signature-verification.json` alongside the signatures directory.

Before switching Web and Worker to that one volume and `profileSha256`, run
the [native scanner check](../../../scripts/apply-neon-development.md#native-scanner-check)
with the exact image ID. Require the clean PDF, checked PNG and blocked
sample results. Keep the previous pair on failure only while it is current.
Alert before the earlier of publication or verification reaches 24 hours.
If the publisher is late, hold scanning and never redate the files.

The December 17 offline test used simulated Linux files and verifier output.
It rejected changed pins, a wrong signer, rollback, patched or stale inputs
and future dates. Changing the image alone did not renew either timestamp.
The first engine-only build `fa98d812` lacks this step. The exact published
image, fresh signed inputs, scheduled switch and recovery remain unverified.

```sh
pnpm --filter @jambo-finance/web exec node --test --test-name-pattern 'Linux scanner refresh|hosted document jobs stay separate|ordinary worker refreshes one exact expired release' tests/database/tax-filing-case-services.test.mjs
```

The Linux document launcher builds with GCC 12.5 and Linux headers. A
native Linux arm64 rehearsal of its policy admitted the exact tool and
loader, read the current file, wrote only to its work directory, and
refused socket creation, inherited extra descriptors and a second
executable. The x86-64 launcher compiled. The local x86-64 emulator
refused Landlock. Node 24.22.1 passed the startup probe and subprocess
streams on native Linux arm64 with the same architecture-only test changes.
The selected native x86-64 image and full scanner still need the joined
image test. [Kernel isolation proof](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-linux-sandbox-nqRBwT/landlock-policy.log)

Keep PostgreSQL, S3 and worker leases in the existing document worker.
Run each checked tool with the pinned Linux launcher. Give it the current
input and signed definitions read-only, its own writable work directory,
the pinned executable and required libraries, a fixed environment and
standard streams. Require Linux Landlock ABI 6 or later and enforce socket
and child-process restrictions before launch. Pin the Linux
`processorProfileSha256` in the Web and worker release settings. The matching
profile includes the installed launcher, tool and library hashes, exact
ELF loader, required runtime files and freshly verified signature receipt.
Worker startup runs the installed launcher's `--check` before opening
storage or a database. The macOS profile remains available for the scoped rehearsal.
[Linux security policy](https://docs.kernel.org/userspace-api/landlock.html) ·
[Verified scanner package source](https://github.com/Cisco-Talos/clamav/releases/tag/clamav-1.5.5)

#### Named Household confirmation

The scoped practice Intake uses the existing Save to record a named person's
competing claim, custody or release, and dependent joint-return answers.
An explicit group response submits a separate answer for each displayed topic.
The server stamps each answer with the scope revision, actor and saved time.
Changed household facts invalidate the affected confirmations and preserve the
other answers. When a change invalidates every stamp, the saved empty list
tells Intake to ask for confirmation again. Review and a new Send still need
current answers. Earlier Send receipts stay available and year-end facts still
need Staff review.

Select one fictional case with `JAMBO_LOCAL_HOUSEHOLD_CONFIRMATION_CASE_ID`.
The December 18 first-time dependent and joint draft checks in
`pnpm test cases guided-intake` passed. A blank name saved and reopened.
Changing residence during confirmation failed. With confirmation switched
off, copying earlier answers after changing months at home or hiding a
person still blocked Send. Clearing the last person restored Review with
either setting. Staff could read the exact practice receipt after a later
edit only while permission was current. Ordinary Texas joint Send still
requires zero dependents and no hidden rows or active confirmations.

[Account's phone check](../../../README.md#first-time-household) reopened
revision 10 with zero dependents and unchanged file receipts. All 84 Intake
checks passed. [Staff's bilingual check](../../../../../docs/output/.tmp/staff-dependent-browser-M7ZtoT/result.json)
distinguished missing, uncertain and zero answers at 390 and 1440 pixels.
Warm p95 was 33.72 ms for 20 unchanged returns to Review and 6.83–10.84 ms
for four groups of 20 jumps between people, with no failures. These timings
exclude saving and receipt retrieval. Neither check collected identifiers
or determined eligibility.

When the Mac had no free shared memory slots, the existing
[PostgreSQL helper](../../../../../docs/output/.tmp/postgres19-assessment-vvzbpmnh/docker-pg-tools.mjs)
ran the receipt check on local PostgreSQL 18.7 without networking, host mounts or
published ports. Use a private `postgres:18.7-bookworm` container with
`--entrypoint sleep` and `infinity`. Pass its ID, `major: 18`, a new private
directory, Node and Docker paths and `unix:///var/run/docker.sock` to
`prepareDockerPostgresTools`. Set `TAX_FILING_CASE_SCHEMA_POSTGRES_BIN` to
its `bin` for that check alone. Run its `cleanup()` before removing the
container and volume. All temporary resources were removed.

The December 10 native regression passed, including a refused rename and an
exact Send replay. Account's phone-size browser saved both named people's
answers, changed one custody answer to Not sure and reopened the same result
after a lost response and restart. [Household browser result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-q745ci06/native-automatic-receipts-3ZG4FI/restart-proof.json)

The focused bilingual check used the same fictional draft throughout. Its
first admission omitted the confirmation. After both names changed, the
admitted empty list matched the saved draft, and English and Swahili both
asked for confirmation again with every choice unselected. The browser and
disposable resources closed. [Renewal browser result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-4_97fhpr/native-automatic-receipts-JJXkJw/restart-proof.json)

The fictional spouse pilot requires migration 0034, the optional Web grant,
and `JAMBO_INTAKE_SPOUSE_INVITATIONS_ENABLED=true` with the selected IDs in
`JAMBO_INTAKE_SPOUSE_INVITATION_CASE_IDS`. The primary filer shares a one-time
link with the intended spouse. That person signs in, accepts, and returns to
their income section through the case URL without the token. The shared draft
revision protects both editors. Withdrawing an invitation or changing the named
spouse ends that access. The link grants only spouse answers and has no bearing
on upload permission or Form 8879. Run `pnpm test cases guided-intake` in the
disposable test environment. The regular app keeps this pilot off.
Five focused readiness checks passed, including No, Not sure, missing spouse
answers and complete joint and single drafts. Five configuration checks passed.
The migration, restricted permissions, native Send and exact receipt retry
passed on a disposable database. The two-account browser verified the ordinary
same-device Save, separate spouse sign-in and Save, token-free return and
revocation while signed in. The joint worksheet rehearsal used the existing
real-document Texas fixture. It saved one checked W-2 and the separate spouse
answers, kept one Send receipt on exact retry, and reopened that receipt after
assignment. Assigned Staff opened the same submission and exact file, with
separate primary and spouse sections. The first browser open took 3.04 seconds
including navigation. Warm p95 remains unmeasured. With the accepted scanner
profile and disposable database, select `JAMBO_ACCOUNT_SHORTER_PHONE=1` and
`JAMBO_ACCOUNT_SHORTER_PHONE_CASE=joint-tx` for
`pnpm test account browser-guided-intake`.
[Browser result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-n8mv1nsf/settlement.json) ·
[Native result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-bz7eun9k/settlement.json) ·
[Staff worksheet](../../../../../docs/output/.tmp/account-browser/run-pNZsti/review.json).

<a id="synthetic-document-safety-and-reviewed-facts--november25"></a>
### Reviewed preparation facts

Staff can preview a saved page only while its file check and permissions
remain current. Before and after reading the image, the server compares
the same Staff session, qualification, assignment, Intake review grant,
version-specific preview grant and any required W-2 form grant. A change
to the source alone returns 409 only if both checks still admit the same
receipt and page and the image matches its recorded size and hash. A new
grant, different file or uncertain comparison denies access. Neither
response includes an image. See the [Staff workflow](../staff-workspace/README.md#submitted-intake-review)
and [document security policy](../../../../../docs/architecture/ARCHITECTURE.md#5-document-security-and-processing).

The December 16 offline check passed 33 comparisons across the W-2 form,
ordinary worksheet, business attachment and 1099. The Staff route check
also passed for incomplete evidence, withdrawal and session loss. These
checks used fictional records and storage. The W-2 query was compiled
offline. Database execution and browser p95 were outside this check.

```sh
pnpm --filter @jambo-finance/web exec node --test --test-name-pattern 'Reviewed preparation facts checked previews distinguish' tests/database/tax-filing-case-services.test.mjs
```

The selected package and explicit preparation confirmation bind consent,
assignment, native session, and current checks. Confirming **Start preparing**
closes Client Intake editing. The admitted Admin may approve their own checked
work under the selected policy. The enrolled senior path keeps its separate
eligibility and approval rules. Unknown, unreadable, or conflicting values block
approval. Positive ordinary-app Admin acceptance remains open. See the [local
integration record](../../../../../docs/output/.tmp/secure-upload-review-2026-11-25/execution.json).

On the configured localhost origin, `JAMBO_LOCAL_JOINT_PREPARATION_W2` can
select one primary W-2 in the second fictional Texas practice case. Supply the
case, saved submission, employer, form number and whole-file version as
`taxFilingCaseId`, `submissionId`, `sourceId`, `formNumber` and
`documentVersionId` in one JSON object. The joint agreement, current checked
file, assigned Staff and separate form and preview grants are still required.
This setting grants no spouse document access or replacement permission.
The controlled Auth recovery let the original fictional Client pass the
running app's password and authenticator checks and reopen the original
Send receipt. The
[private joint setup](../../../../../docs/output/.tmp/secure-upload-review-2026-11-25/local-app-integration/joint-return-development.mjs)
checks the exact saved submission, whole W-2 and current Staff authority.
Its return step takes a private fictional PDF only after Staff approves those
W-2 facts. The offline checks refused mismatched case and file inputs, unsafe
paths and changed PDF bytes.

If the saved W-2's safety result has expired, the private local recheck can
run once on that same version with current trusted scanner evidence. It
appends a result and keeps the original file, Send receipt and ordinary
upload retry limits. `pnpm test cases reviewed-facts` passed 53 checks with
one optional scanner check skipped. The test used simulated scanner evidence
and verified exact retry, refusal after a version change, and refusal of a
read, preview or write when the session or grant expired before completion.
The regular development app's exact saved W-2 then passed a fresh check
using verified ClamAV definitions 28206. The existing Admin signed in and
started preparation on that submission. The first worksheet reads exceeded
the browser's 15-second deadline. After removing repeated database reads,
the facts request returned in 13.1 seconds and the protected page request
in 12.2 seconds. The checked PNG rendered at five viewport widths from
320 to 1440 pixels. These individual readings are above two seconds and
do not establish warm p95. The Case service still checks current session,
assignment, form and preview grants, and file safety on both sides of the
private preview read. The regular app saved the Admin's exact W-2 facts
approval and the separate return approval. The original fictional Client
signed in and reopened the same Send receipt. The protected link returned
the 1,232-byte PDF whose SHA-256 matched approval revision 3. The owner's
separate draft matched its saved fingerprints.
[Case check and cleanup](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-92m0b_z9/settlement.json) ·
[Regular-app recovery, approval and PDF](../../../../../docs/output/.tmp/account-browser/receipt-reload-L7IYFI/review.json#L485) ·
[Auth recovery rules](../authentication/authentication-guide.md#manual-recovery-after-losing-every-sign-in-method).

#### Founder original export

Original downloads need a custodian grant for the exact case, version and
purpose. The Case service checks fresh founder authentication, current file
safety, and the custody decision from migration 0038 for that exact upload.
It reads only sealed originals, rechecks authority, and records authorization
before returning bytes. The private operator uses the Case write lock for
custody decisions and grant withdrawal. The existing preparation endpoint
offers this action only for one explicitly enabled localhost practice case.

`pnpm test cases reviewed-facts` passed 54 checks on disposable PostgreSQL,
with one existing scanner test skipped. The route returned the exact fictional
PDF and a matching audit entry. It refused ordinary Staff, an Admin without
the grant, stale verification, changed bytes, and a hold or grant change during
storage. The test supplied fictional bytes. [Case result and cleanup](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-k9l9btl9/settlement.json).

The joined Staff browser check returned the Admin to the exact Case,
submission and file after fresh password and authenticator sign-in. The new
confirmation opened with an empty reason and no automatic download. Explicit
confirmation downloaded the exact 721-byte original and matched its hash to
one authorization. Grant withdrawal during sign-in hid the confirmation and
denied a direct request before storage or audit. Withdrawal during storage
also denied the download. Ordinary Staff opened the checked page. All 137
Staff checks passed with disposable PostgreSQL and local custody. The single
confirmed download took 80 ms, so it has no warm p95 measurement.
[Browser result and cleanup](../../../../../docs/output/.tmp/staff-original-download-return-x0qg4dea/verification.json).

The regular development database has migrations 0037 and 0038 and the
restricted Web permissions. The exact fictional upload is still current.
Monorepo found one verified active founder. Auth confirmed that the second
account's approval covers practice filing and that the existing founder tool
only supports initial setup. Regular-app export is off pending approval and
verified enrollment of a separate founder as issuer. Once enrolled, the
operator must check both founder memberships and the exact saved file and
current safety result before saving custody and an expiring grant under the
same Case write lock. The regular browser check must use fresh sign-in,
require explicit confirmation, then match the saved original's size and hash
and one authorization record. A withdrawn grant must deny the download.

#### Texas joint W-2 replacement

During preparation, the assigned senior or eligible founder can request
one whole, single-page W-2 from the primary filer for the same employer.
The original Send stays intact. The correction
requires current verification and consent for both adults, a clean check and
an explicit replacement Send. Staff needs a new preview grant for that version.

With disposable PostgreSQL, run
`JAMBO_CASE_STAFF_CONTROLS=1 JAMBO_CASE_FOUNDER_PREPARER=1 pnpm test cases document-request-reader`.
Both founders independently used the attachment offer and saved one exact
request on retry. The protected handler refused a changed page, stale token,
another worker and preview-only access. Three checks passed. The unrelated
upload check was skipped. This used the selected local parent receipt only.
No new upload or Send ran. Release custody and Client routing stay separate.

Run `pnpm test cases joint-w2-replacement` with disposable PostgreSQL, the
saved Texas example and a fresh, verified `JAMBO_DOCUMENT_PROCESSOR_PROFILE`
and `JAMBO_DOCUMENT_PROCESSOR_PROFILE_SHA256`. Use
`pnpm test cases joint-w2-replacement-client` for Client reply validation alone.

On December 15 the [focused checks](../../../../../docs/output/.tmp/joint-w2-e2hdiU/proof.log)
used reconstructed revision 9 records with preparation already underway.
The original receipt reopened unchanged. After the new grant, the assigned
senior and primary filer received identical 19,325-byte checked PNGs. The
wrong Staff member, missing verification for either adult and a withdrawn
grant each returned 403. The temporary database and private files were removed.
The server requires an explicit case and receipt binding.

Run `pnpm test cases joint-w2-app` with the same prerequisites. It restores
the revision 9 case and original 779-byte W-2, starts Next on a private
local port and sends the senior's request through the Staff route. In
Codex, sign in as the primary filer with the supplied authenticator.
Upload the corrected PDF, review it after checking and choose **Send
replacement**. Lock the Client session. Sign in separately as the assigned
senior, open the new Work receipt and choose **Attachments → View checked
copy**. Lock Staff and create the printed finish marker to compare the
image and receipts and close the app.

The [December 15 in-app check](../../../../../docs/output/.tmp/joint-w2-app-FnjuQN/proof.log)
passed through the actual Next routes without a bridge. Staff received 403
before the new version's grant. Afterward the viewer showed the corrected
primary W-2 and all 19,325 bytes matched the Client's checked image. Both
receipts reopened and the original submission stayed unchanged. Its 4.12 s
preview included 600 ms on the server. The earlier timer left 3.52 s
unaccounted for between browser and automation.

For timing only, `JAMBO_CASE_JOINT_PREVIEW_TIMING=3 pnpm test cases joint-w2-app`
prepares a fresh fictional correction through the local routes. Sign in as
the assigned senior. From the open worksheet, open and close the same checked
copy three times. Lock Staff and create the finish marker. Each click must
show the matching decoded image in under two seconds.

The [December 15 timing check](../../../../../docs/output/.tmp/joint-preview-timing-EKRYk3/proof.log)
in Codex (English, 1280 × 720) took **221 ms** on first open and **200 ms**
and **153 ms** on reopen. No opens failed. Both access checks together took
100–124 ms per open and the file read took 3–4 ms. The slowdown did not
recur. Two reopens cannot establish warm p95. Both runs removed the temporary
app, database, private files and raw sign-in log.

The local app limits `JAMBO_LOCAL_JOINT_W2_REPLACEMENT` to the selected
case, approval, receipt, employer and version. The read-only
`JAMBO_LOCAL_JOINT_W2_PREVIEW` setting cannot accompany writes. The browser
check ran the scanner directly.

For automatic pickup, run `pnpm test cases joint-w2-worker` with the same
scanner and built Worker and Mail packages. Allow about four minutes. Only
the fixture's private `doc-wake.sock` can receive the replacement signal.
The [December 15 worker check](../../../../../docs/output/.tmp/joint-w2-worker-wWmW1J/check.log)
used the Client documents route on two isolated copies of revision 9.
The fixture ran the route's callback after commit in one copy and withheld
it in the other. The document-only worker claimed and completed the job
in 0.086 and 19.317 seconds from save with the signal, and 119.910 and
139.659 seconds without it. Each job had one clean scan and zero retries.
No Client polling, Send or email was involved. Both original receipts stayed
unchanged. Both workers stopped and the private files and databases were removed.

With the same setup and built Mail and Worker packages, use
`pnpm test cases joint-w2-notice` to stop before another upload or Send.
On December 15 one Staff request and its retry queued one job. The
restricted worker checked the named primary filer's link twice through
the private Web socket and captured one message. A wrong attempt, missing
spouse verification, the file-request setting alone and a completed job
could not reopen the link. The temporary database, sockets and worker
closed. This check supplied the exact case and receipt to the reader.
Regular startup leaves replacement mail off. Mail link timing and real
delivery remain unverified.

#### Requested page replacement — December 6

Assigned Staff with the separate request permission may name one checked page
of the selected submission and leave a client instruction. Only that upload
slot opens; the draft answers and ordinary upload actions remain closed. The
client reviews the checked replacement and explicitly sends the updated package.
The earlier submission, receipts and approvals remain in history. Preparation
resumes on the new package, and the new page still needs its own preview grant.
When configured with the captured-mail test adapter, the original request and
one notice intent save together. Before capture, the worker rechecks the exact
open request, checked-page identity and current named Client. The email links
to the request in Intake without including the instruction or document details.
This first local exercise allows one replacement file containing one page.
Failed or pending checks hold Send; they do not approve a file or send it later.
Run `pnpm test cases reviewed-facts` for authority and `pnpm test cases documents`
with a freshly verified processor profile for the real two-page exercise.
See the [private sprint result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/case-replacement/verification.json)
for the earlier native scope. The [December 8 in-app notice check](../../../../../docs/output/.tmp/review-ready-mail-2026-12-07/verification.json)
verified one captured email, the exact requested page and the same result after
reload. The full replacement through approval in the regular app and on the
tablet remains open.

#### Private case file requests and worksheet attachments

For ordinary requests, either assigned founder must still match the original
case approval, active membership and review permission. A W-2 correction also
requires permission for the exact form and checked version. With the saved
Texas `run-4ivty0` report, run
`JAMBO_CASE_FOUNDER_PREPARER=1 pnpm test cases document-request-reader`.
On December 17 both founders separately requested a file and a correction.
The original receipt stayed intact. An unassigned worker, wrong page, changed
founder list and stale membership were refused. Three checks passed. The
separate upload exercise stayed off. This checked preview permission only.

The assigned preparer can request up to four separately tagged files from the
primary Client on one configured practice case. Each slot has its own allowed
PDF, JPEG or PNG types. The private link returns to the exact case and request
after sign-in. A saved file receipt adds one immutable version and a processing
job. Upload progress stays separate from file checks and Staff resolution.
Staff can include one optional plain-text instruction of up to 240 UTF-8 bytes.
Only the assigned worksheet and the named Client's protected request show it.
The named Client can open the exact checked PNG from its saved slot. Staff
needs current assignment, package access and the version's own preview grant.
Submitted business income and expense files use the same checked viewer.

Use registered migrations 0039 and 0040, the `fileRequests` Web grant option, the existing
trusted development document processor, and `JAMBO_LOCAL_PRIVATE_FILE_REQUEST_CASE_ID`
for the exact fictional case. The migration and grants stay optional. Check the
named private request and California business attachment cases in `pnpm test cases documents`.
The December 10 native request passed with signed scanner edition 28207. The
instruction survived retry and reload, and one file filled one of two slots
with the same receipt and job on retry. The named Client opened the exact
checked PNG, which later matched the separately granted Staff copy. Wrong
case, request, slot, version and preview identifiers were refused. The original
Send stayed intact. The disposable database and volume were removed.
[Native private request result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-file-instruction-CeM0MV/check.log)

The English and Swahili browser checks kept the same request and receipt
after reload. Staff received the matching checked image after the version
grant. The wrong link, a missing Staff preview grant and a locked Staff
session produced no image. The two Staff warm samples were 165 ms and 148 ms.
These checks did not measure p95 or withdraw a Client's access.
[Staff browser results](../../../../../docs/output/.tmp/staff-handoff-2026-12-06/verification.json#attachmentsAndNoticeChecks2026_12_10)

The joined California browser check followed the private link through native
sign-in. The named Client reopened the saved receipt and saw the same checked
image as assigned Staff. A different signed-in Client received HTTP 403 with
no image. The original Client's Dashboard kept the saved Send and linked the
exact approved practice return after approval. The disposable resources closed.
[Joined browser result](../../../../../docs/output/.tmp/account-browser/run-bszZHf/review.json)

Migration 0041 adds the document-request delivery kind. The exact-case local
capture setting writes one notice on the same transaction as the first
request. Exact retries reuse the request. The worker verifies the recipient
and attempt before using the generic saved link. A filled request or changed
contact, language or access makes a pending notice ineligible. The isolated
Case check forced a rollback, captured one notice and rejected the exact
request and preview after withdrawal. It used the separate checked document
composition with the two notice flags enabled. The regular selector kept its
existing pilot requirements. [Case capture result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-document-request-mail-c1Y0n8/check.log)

For the saved worksheet, an explicitly scoped `JAMBO_LOCAL_PREPARATION_NOTICE_CASE_ID`
read can show failed or uncertain review-ready, replacement and filing notices.
It verifies the saved event and current notice-specific Staff authority. The
read uses the existing authorized Mail metadata. Only the notice kind and an
issue status leave the service. Use the existing reviewed-facts checks.
The native review-ready assertion passed on the final exact notice lookup.
The replacement and federal filing assertions passed on the corresponding
saved events, including federal acceptance after a California retry.
[Review-ready result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-review-ready-read-CTmXfh/review-ready-read.log)
· [Replacement and filing results](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-notices-EHjk5p/case-notices.log)

#### Reviewed returns

The reviewed-return service and Client/Staff route are in the app. Preparation,
approval and Client viewing require separate current grants. Each decision
retains the selected submission and approved return/Form 8879 versions; the
PDF download rechecks access and the exact copy after reading bytes. The
local preparation pilot requires explicit `JAMBO_LOCAL_REVIEWED_RETURN_CASES`
entries (case ID and required state codes) and an operator-registered private
practice copy. `JAMBO_LOCAL_REVIEWED_RETURN_NOTICE_ENABLED` optionally queues
the practice notice on the same transaction in that isolated fixture only;
the capture worker is separate from live delivery. No live signing, filing or
email is enabled. Run
`pnpm test cases reviewed-facts`. The focused disposable check passed the
route, exact copy, practice confirmation and simulated notice, including
rollback after enqueue. The named disposable browser check also passed Staff
approval, the exact Client PDF download and reuse of the saved practice receipt
after reload. The regular app and physical-device rehearsal remain open. See the
[verification record](../../../../../docs/output/.tmp/reviewed-return-2026-12-07/verification.json).

Practice PDFs download with a `fictional-` prefix. The one-page Form 8879
sample checks access to the exact saved file. Live returns use the approved
PDF from private storage. The Dashboard shows payment receipts in the case.
A focused route check confirmed the filenames and exact PDF bytes.
[Practice download result](../../../../../docs/output/.tmp/review-ready-mail-2026-12-07/verification.json#L807).

The [fictional submission receipt](../../../../../docs/output/.tmp/app-ux-audit-2026-12-11.y7QfloLz/fictional-submission-receipt.pdf)
shows the saved Send time, file count and receipt ID. The one-page design
uses ReportLab and the approved Outfit font and logo. The app still shows
submission receipts on the case page.

### Practice filing history

The isolated reviewed-return pilot can record separate federal and state
filing attempts with `JAMBO_LOCAL_PRACTICE_FILING_ENABLED=true`. Each attempt
requires an operator-registered jurisdiction artifact tied to the current
approved return and its own practice authorization reference. An owner with
the current release grant records a simulated submission. A separate
authorized reconciler records its acknowledgment or rejection and follow-up.
Retries reuse the original receipt. A state correction creates a new attempt
and leaves the earlier state records and federal acceptance in place. Late
evidence stays with its original attempt. The Client sees its own filing
status without internal reasons or evidence identifiers. The Staff release
choices come from the current approved version and separate release grant.
The acknowledgment form offers released attempts that still need a first
outcome. Run `pnpm test cases reviewed-facts` on a disposable database. The December 8 run
used migration 0033 and the restricted filing role. It passed 49 checks, with
the optional scanner check skipped. Texas reached federal acceptance without
a state attempt. California kept its original federal receipt through a state
rejection, an unknown state result and acceptance of a corrected state file.
The unsent validation case, exact retries, access refusals and Staff option
lists passed. The browser response-time target remains unmeasured for this flow.
[Native test log](../../../../../docs/output/.tmp/filing-options-native-53268num/reviewed-facts.log).

The Dashboard matches each jurisdiction to the return version and review
revision on its own filing record. An unstarted jurisdiction has no match.
The December 20 check used the reviewed-facts fixture with
`JAMBO_CASE_MANUAL_FILING_EVIDENCE=dashboard pnpm test cases reviewed-facts`.
All five test entries passed. A Texas validation failure and a verified
unsent return retained their approvals. The California retry used the
corrected copy while federal acceptance stayed with the original, even
after late evidence arrived for the first state attempt.

The captured filing notice is separately enabled by
`JAMBO_LOCAL_PRACTICE_FILING_NOTICE_ENABLED` on a disposable practice case.
One newly recorded federal acceptance can save one notice. The worker checks
the accepted event, original federal artifact and current Client access before
capturing the protected Case link. Later state work leaves federal history
unchanged. The [0036 migration check](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-yyatcsbz/settlement.json)
passed two cases. The named Mail and Worker checks passed six and eight cases
respectively. In English and Swahili, an exact retry kept the original federal
acceptance receipt and produced one captured notice per fictional case. Each
link opened the exact case after password and authenticator sign-in. The
Dashboard showed Federal Accepted, California not filed and the original
Intake receipt link. All 80 warm desktop browser actions passed. Case reopen
p95 was 1.02 seconds in English and 0.89 in Swahili. Back to Dashboard p95 was
0.21 and 0.20 seconds respectively. Each action had 20 samples per language.
The disposable browser, app and database closed. Sign-in latency, the regular
local runtime and physical devices remain unmeasured. The pilot stays off in
the regular app. [Browser results and cleanup](../../../../../docs/output/.tmp/review-ready-mail-2026-12-07/verification.json:419).

### Manual filing and preparation fee evidence

Under the [founder decision](../../../../../docs/architecture/ARCHITECTURE.md#founder-case-authority),
one authorized founder can check the exact package, record a verified
transmission and record the agency response. Migration 0042 keeps these
decisions separate. A Staff check cannot replace the releasing founder's
check. Recording one's own transmission and response requires both current
permissions for the same office, case and jurisdiction. An independent
recorder can still match the response to the original attempt.

The exact saved-submission link can also open a filing-only Staff view.
`manualFilingStaffEntry` resolves the current approved version from that
submission and returns only the approval identifiers and the jurisdictions
covered by the viewer's current filing grants. It uses the configured office
and native workspace session. Preparation, file access and the Work list use
their own permissions. The existing jurisdiction read and commands check
signer authority for new filings and match later evidence to the retained
attempt. In the isolated Next browser check, separate signed-in operators
recorded California attempt 2 and its accepted acknowledgment. Attempt 2 kept
its link to the first rejection, and the original federal acceptance still
matched revision 3. A mismatched submission and a locked session returned no
filing data. Four lookups took 56–117 ms, with too few samples to establish
warm p95. The disposable app and database closed. No live filing occurred.
[California browser result](../../../../../docs/output/.tmp/staff-handoff-2026-12-06/verification.json#localCaliforniaRetry2026_12_11)

The private office registrar uses the same 0042 schema. An authorized operator
provisions an independent database login using
`buildManualFilingRegistrarGrantStatements(role)` from
`apps/web/scripts/neon-runtime-profile.mjs`. The service requires the named
registrar's current Staff role and membership revision, a selected case and
office, and a separately verified custody source that matches the exact
jurisdiction, approval and evidence hash. It appends evidence only. Signer
authorization, the founder's package check and acknowledgment permission still
apply. The service has no public route or provider operation. An office-owned
source and its activation are still required for real evidence.

`pnpm test cases manual-filing-registrar` verified all three evidence kinds on
one disposable approved case. A separate restricted login retained the exact
receipts on retry, refused changed keys and mismatched attempts, and could
neither write filing events nor modify evidence. The real Staff service denied
the package until the separate fictional signer proof was supplied. The check
used no provider or browser, so interactive response time is unmeasured.
[Registrar result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-manual-filing-registrar-JjL5Nq/check.log)

Migration 0043 records the named payer's separate fee agreement, the exact
issued invoice and later verified settlement events. A late settlement stays
with the original invoice after the return changes. Live filing requires the
verified signer, office and provider records for the selected return.

On December 17, `JAMBO_CASE_MANUAL_FILING_EVIDENCE=1 JAMBO_CASE_PREPARATION_FEE_EVIDENCE=1 pnpm test cases reviewed-facts`
passed five checks. One founder recorded the California rejection. The other
checked the correction and recorded attempt two and its acceptance. Each
worked alone on that attempt. Federal acceptance stayed intact. Uncertain
transmission, changed signer authority, withdrawn release access and a Staff
release were blocked. The historical $150 payment stayed on its original
invoice. [Earlier Case evidence](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-manual-filing-fee-E2F7Fx/check.log)

The reviewed-return POST admits filing and Staff fee operations only with
explicit server policies and separate current grants. Manual filing
offers come from the same approval and evidence checks as the write. The fee
read returns status for the exact approved return and configured merchant.
The joined native test passed all three operations and refused the unconfigured
reads. It also refused a revoked fee grant and omitted
rehearsal results from the office-only Dashboard readers. Real office and
provider sources are still required before activation.
[Staff route test](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-staff-filing-fee-bYkhM5/check.log)

Migration 0046 records verified office invoice, checkout and settlement
evidence separately from the fee ledger. Web reads the protected evidence.
Provision the finance registrar as a separate login without role memberships,
object ownership, or elevated privileges. An authorized database operator uses
`buildFinanceRegistrarGrantStatements(role)` from
`apps/web/scripts/neon-runtime-profile.mjs` to render its explicit grants. The
registrar uses the native session and the existing issue and reconcile grants
to append verification or withdrawal under the Case lock. PostgreSQL requires
one updateable column per row-lock target. These limited grants cannot change
access, unlock a session or extend its lifetime.

On December 17, `pnpm test cases manual-filing-registrar` passed both test
entries. Each founder issued a fictional $150 invoice and recorded its exact
verified settlement once. The service checked who issued the invoice, even
when someone else recorded the evidence. Staff could not settle their own
invoices. Wrong amounts, revoked permission, pending payments and holds
blocked the issuer. A separate reviewer handled refunds.

Run `JAMBO_CASE_STAFF_CONTROLS=1 pnpm test cases manual-filing-registrar` for
the Staff fee operations alone. On December 17 both test entries passed.
The protected handler recorded a verified invoice and its cleared settlement
once each. A changed request, amount, false payment claim, wrong grant and
withdrawn authority were refused. The browser supplies an evidence ID.
The server resolves the merchant, payer, agreement, amount and invoice.
This records an existing invoice. It cannot issue a charge.

The December 17 [Staff browser check](../../../../../docs/output/.tmp/staff-folio-native-lMbk92/result.json)
passed with the protected handlers, a fictional founder session and disposable
PostgreSQL. The assigned founder opened the checked W-2, recorded the verified
$150 invoice and separately cleared payment, then requested replacement of
that exact page. Each action saved once. The Texas joint receipt stayed at
revision 9. Lock hid the worksheet and the preview returned 403 without an image.

In English at 820 CSS pixels, 20 warm opens per view had no failures.
The 95th percentile was 117 ms for preview and 58 ms for the fee view.
Single writes took 111 ms for the invoice, 107 ms for settlement and 108 ms
for replacement. The [Staff test](../../../tests/browser/staff.test.mjs)
uses `JAMBO_STAFF_FOLIO_NATIVE=1` and `JAMBO_CASE_STAFF_CONTROLS=1`.
Only the private `withStaffCaseControls` callback supplies fictional evidence.

The private registrar requires a trusted `isRoutineSettlement` check for
the issuer. Staff controls require it for every settlement. It must confirm
the issuer, payer, approved terms, merchant, invoice and transaction and rule
out exceptions. Only the test supplied that check. Missing proof keeps this
path closed. The temporary app, browser and databases were removed.
Hosted performance, live filing and payment remain unverified.

Keep checkout closed until the provider supplies the link directly for the
verified merchant and invoice. The app must reject manually copied links and
per-case checkout settings. Only tests may use fictional checkout links.
Existing payment evidence stays intact.

Run
`JAMBO_CASE_OFFICE_FEE_WITHDRAWAL=1 pnpm test cases review-send-checkout-mail`
for the focused check. The separate login saved and withdrew fictional
evidence. PostgreSQL denied fee-ledger writes, changes to saved evidence,
and reads of passwords and authenticator secrets. Web retained read-only
evidence access. Checkout closed after withdrawal, and Client, Staff and
Dashboard stopped showing Paid after settlement evidence was withdrawn.
The original settlement stayed in the ledger. This check used disposable
PostgreSQL. Provisioning a live login and verifying a real merchant remain
open.
[Office fee evidence result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-finance-registrar-agPKPu/check.log)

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

<a id="private-development-storage-setup"></a>
### Private development storage setup

**Keep the two storage tests separate.** The website's tax documents use the
[private S3 and customer-managed encryption plan](../../../../../docs/architecture/ARCHITECTURE.md#5-document-security-and-processing).
Backblaze B2 is proposed for exact incoming email originals, including their
attachments, not as an approved replacement for that tax-document store.
Neither test should use the existing practice files, taxpayer records, or a
production bucket. The following describes the restricted setup; see the
verified development result below before changing or creating resources.

**Website uploads — AWS S3:**

1. Use the existing Jambo Finance AWS project in Ohio (`us-east-2`). Confirm
   the account's billing plan and spending limit before creating a resource.
2. Create a separate general-purpose S3 bucket for development only, with a
   neutral unique name such as `jambo-finance-tax-dev-<unique>`. Block all
   public access, enforce bucket ownership (no ACLs), enable versioning before
   uploading, and choose a dedicated, single-region customer-managed KMS key
   in Ohio for default encryption. Require HTTPS. Keep prior versions and
   apply no removal or irreversible retention rules for this exercise.
3. Use short-lived, separate test credentials. For a small single-part upload,
   the writer needs `s3:PutObject` on the designated synthetic input prefix
   and `kms:GenerateDataKey` on the selected key. The independent reader needs
   `s3:GetObjectVersion` for that prefix and `kms:Decrypt` on the same key.
   Neither needs deletion, account-wide bucket listing or permission changes.
   Have the owner verify the bucket and key settings separately. Review the
   roles against [S3 API permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html)
   and [SSE-KMS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingKMSEncryption.html).
   Scope key use to the S3 service and exact bucket context. Use the approved
   private credential setup; never send secrets in chat or put them in Git.
4. Upload a small fictional PDF with a generated object name. Record its
   returned S3 version ID, byte count and independently calculated SHA-256
   hash. Read that same version with the reader and compare every byte;
   test denial outside the assigned prefix and for unauthorized operations.
   This initial check proves storage, not a safe preview. The existing
   receipt now has a private S3 adapter binding the provider version.
   The processing worker must read exact quarantined
   versions and write checked copies to a separate prefix; the preview
   service reads checked copies only. Keep the existing scan, receipt and
   current-case access rules. Do not expose storage URLs or keys to Staff.

Budget for storage and every retained version, requests and transfers, the
customer-managed key (currently $1/month, prorated, plus use), and restricted
encrypted audit logs/monitoring. See [S3 pricing](https://aws.amazon.com/s3/pricing/),
[KMS pricing](https://aws.amazon.com/kms/pricing/) and
[S3 monitoring](https://docs.aws.amazon.com/AmazonS3/latest/userguide/monitoring-overview.html).

**Incoming email originals — optional Backblaze trial:**

1. Choose **US East** before signup for the intended US storage arrangement;
   the Backblaze account region is fixed at creation. Confirm the intended
   location with the owner first. The [region list](https://www.backblaze.com/docs/en/cloud-storage-data-regions)
   identifies US East as Reston, Virginia, not Ohio. Use the actual bucket's
   endpoint rather than guessing its region code.
2. Create one separate private bucket, verify Backblaze-managed encryption
   (SSE-B2), and [keep all file versions](https://www.backblaze.com/docs/cloud-storage-lifecycle-rules).
   Record its bucket ID and one neutral synthetic-only prefix. Do not enable
   live ingestion, replication, or permanent retention in this test.
3. Use [short-lived custom application keys](https://www.backblaze.com/apidocs/b2-create-key)
   restricted to the exact bucket and prefix: `writeFiles` for upload and
   `readFiles` for the independent reader. `listFiles` is needed only for a
   separate version enumeration check. The owner retains provisioning access;
   neither test key needs deletion or account administration. Do not share
   key secrets. Calculate the byte count and SHA-256 locally before uploading
   one made-up `.eml` with an attachment as `message/rfc822`. Save the file ID
   returned by the Native API, then [download by exact file ID](https://www.backblaze.com/apidocs/b2-download-file-by-id)
   with the separate reader. Compare bytes and open the fictional attachment.
   One bucket proves the primary readback only. Independent recovery also needs
   a separately administered destination, exact destination version and
   recoverable source-to-destination records, with primary access unavailable.

The held Backblaze adapter has passed simulated provider checks but no real
Backblaze test. Its current exact key list omits `readBuckets`, which the
[official S3 compatibility table](https://www.backblaze.com/docs/cloud-storage-s3-compatible-app-keys)
requires for the bucket access and versioning checks. Correct and check the
private adapter before issuing application keys; a broad owner key is not a
substitute. Account-wide bucket name visibility is not part of this trial.
Backblaze currently prices pay-as-you-go storage at $6.95/TB/month after the
first 10 GB, with usage-dependent transfer charges; set
[caps and alerts](https://www.backblaze.com/docs/cloud-storage-data-caps-and-alerts)
and check [current pricing](https://www.backblaze.com/cloud-storage/pricing).

**December 7 development result — PASS.** The dedicated Ohio S3 bucket,
customer-managed KMS key, two scoped test roles and monitoring-only budget are
ready. A fictional 781-byte PDF was uploaded with the writer and retrieved by
exact version with the independent reader; the SHA-256 and every byte matched.
All seven unauthorized-operation checks returned AccessDenied. The three
actual-spend alerts ($5, $10, $20) and $20 forecast alert exclude credits and
refunds. The Free Plan was active with $99.9981 remaining at preflight and is
scheduled to expire April 20, 2027. The bucket is synthetic-only. The initial
smoke test retained one fictional version. [Verified storage receipt](../../../../../docs/output/.tmp/s3-development-2026-12-07.YHf9l2/verification.json).

The actual isolated upload, receipt retry, scanner, checked Client and assigned
Staff preview, Send and revocation passed against private S3 on December 7.
See the [application result](../../../../../docs/output/.tmp/s3-development-2026-12-07.YHf9l2/application/native-check/source-manifest.json).
For ordinary development use, select `JAMBO_INTAKE_STORAGE_BACKEND=s3-development`
and one explicit fictional `JAMBO_INTAKE_S3_CASE_ID` already present in
`JAMBO_INTAKE_MOCK_CASE_IDS`. Web and document worker use the same private
settings and separate short-lived profiles. All other new files and previously
local files remain local. Existing sealed S3 records retain exact version reads.
The native replacement check passed with local storage and with real S3. It
checked a numbered-page request, photo upload, matching checked copies, explicit
Send and current-version Staff approval while retaining the earlier review.
The running-app and tablet rehearsal still needs its fictional case and Staff
assignment. The native fixture drives the file checks, so ordinary automatic
worker wake and browser timing remain open.
Requested page replacement is separately selected only after its additive
migration and narrow grants with `JAMBO_INTAKE_REPLACEMENT_REQUESTS_ENABLED=true`.
Until then, ordinary preparation and saved-submission reads retain their
existing projection and no request/response table is queried.
Backblaze's held adapter and independent restore remain unverified; no
production activation, migration of earlier files or taxpayer data use occurred.
Production logging, retention, recoverability and interactive performance need
their own acceptance.

Development tooling: the official AWS MCP connection is configured in Codex
for the existing Jambo Finance profile and Ohio. The owner's AWS CLI sign-in,
read-only MCP tool discovery and regional lookup passed on December 7, 2026.
The connection uses the pinned AWS proxy 1.8.0 with Python 3.13; the newer
2.0.0 package did not resolve its published dependencies. Keep read-only mode
and use short-lived AWS CLI sign-in credentials; general write-capable MCP
tools were not exposed. The separate authorized development setup used the
existing AWS CLI profile.

### Shared mailbox alert for new Case support

Migration [0018](../../../migrations/0018_case_support_queue_notice.sql) owns
the separately enabled first Case support queue notice. See the [local handoff](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#case-support-queue-notice).

### Staff assignment and client-reply alerts

Case writes the scoped Staff notice with the domain action. Email delivery has
a separate flag, verifies the recipient and current grant, and rechecks delivery
eligibility through the worker. See the [migration guide](../../../migrations/README.md#case-assignment-and-client-reply-notices)
and [worker configuration](../../../../worker/README.md).

### Questions about a practice return page

Signing verifies the open page and signer. Case checks current access, year,
copy and form in the same transaction. The shared conversation shows the
year, copy number, form when applicable and page. It contains no private
link or page receipt. Asking leaves corrections and signing progress alone.

The December 20 `pnpm test cases page-question` check passed. Two adults
saved one question each in English and Swahili. An exact retry reused its
message and audit record. Changed copies, changed pages on retry, withdrawn
access and an old request after renewed access were refused. No email,
Staff alert or delivery job was created. Both focused Case checks used
isolated PostgreSQL 18.7 with fictional records. The temporary databases
and tools were removed. The viewer and browser timings are checked separately.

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

The December 15 follow-up removed 666 lines from the Case suite by sharing
case setup, lock checks, document records, HTTP loaders and notice jobs.
Including 400 lines of concurrent additions, the five files went from
21,426 to 21,160 lines at the final comparison.
All 22 original suites and 398 test declarations kept their names, order,
timeouts and skip conditions. All 306 checks in 11 selected sections passed,
including 242 with disposable PostgreSQL. Nine offline comparisons matched
the document queries, values and results. Reviewed-return setup was checked
offline. No browser, scanner, upload or Send ran. Temporary databases and
comparison files were removed.

The first pass had 326 passes and two optional checks off across 12 sections.
It verified five document setups, exact PDF bytes and 28 shutdown scenarios.
With a controlled timer for the five-second deadline, the 49 HTTP checks took
6.99 s before and 1.96 s after in one run each. These are local test times.

### Preparation pickup rehearsal

Use `pnpm test cases preparation-pickup` with the owned PostgreSQL fixture
for pickup, capacity, approval, expiry, and retry. The [D-019 requirements](../../../../../docs/JAMBO_FINANCE_REQUIREMENTS.md#preparation-pickup-and-approval)
own the role and approval policy.

#### California household practice case

The [seven-file rehearsal](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/joined-shorter-intake-16n929zl/verification.json)
matched the saved Send receipt and opened both checked 1099s after the fixture
created the Staff assignment. In the regular app, Send saves the package and
leaves the case in Draft. A verified founder Admin uses **Start preparing** to
assign the exact checked submission in Staff. The California W-2 rehearsal
uses the explicit `JAMBO_LOCAL_CALIFORNIA_PREPARATION_W2_CASE_ID` setting on
the separately configured fictional Client case, with a California Head of
Household rule and mapping. The setting defaults off and accepts the exact
development localhost origin. The existing case assignment, submission,
per-form and per-version permissions govern preparation and replacement.
Use `--california-replacement` in the
[stock app launcher](../../../../../docs/output/.tmp/account-browser/receipt-reload-L7IYFI/clean-stock-working/run-clean-stock.mjs)
for the two-page check. The signed-in local run assigned the exact
case, saved one Page 2 request and response, and retained both Send receipts
and Page 1. After granting the exact new version, the Staff worksheet showed
the checked 1,584 × 1,224 PNG. It matched the Client copy and saved digest.
That run used mounted, signed-in requests for setup and the actual Staff
viewer for the comparison. The earlier run exercised the visible chooser and
Client Send. The app, browser and disposable database closed.
[Page 2 result](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-c4o55mat/california-normal-replacement.log)
· [Cleanup](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-c4o55mat/settlement.json).

The `--california-timing` mode uses all seven original files, the automatic
worker and the [two-file claim setup](../../../../worker/README.md#optional-case-document-processing).
The scripted run reached saved Send in 93.348 seconds. All seven files were
safe, two checks overlapped, and replay and reopening returned the same
receipt. The last file spent 53.481 seconds in the queue and all checks finished
73.842 seconds after the last receipt. The more closely spaced uploads make
this a different timing workload from the earlier one-file worker run.
[Browser timing](../../../../../docs/output/.tmp/account-browser/run-0j3Hrc/review.json)
· [Worker timing and cleanup](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-f_q5c6bx/settlement.json).
[Joined pass conditions](../../../../../docs/output/.tmp/december-journey-phone-order-2026-12-06/question-map.md#remaining-joined-rehearsals--december-9).

For the combined filing follow-up, the existing native fixture accepts
`californiaFilingReplacement: true` alongside the California filing, reviewed
return and replacement options. On December 10, the existing Account browser
check saw the same ordinary Staff assignment before and after replacement Send.
Page 1 stayed the same, both Send receipts reopened, and the protected Client
and Staff reads returned matching checked Page 2 bytes. Staff opened the new
submission in the browser and approved the revised return at review revision 6.
California attempt 2 used its new artifact and was accepted in practice. Reload
retained all six filing events, including the original federal acceptance and
California rejection. Retrying the deliberately dropped rejection response
returned its original receipt. The checked Page 2 bytes came from the native
handlers. The earlier browser run covers the rendered image.

Run `JAMBO_ACCOUNT_PRACTICE_FILING=replacement pnpm test account browser-guided-intake`
in the disposable runner with a freshly verified scanner profile. In the
December 10 controlled browser, filing reads had 139 ms p95 across eight
samples and normal filing writes had 170 ms p95 across five samples, with zero
failures. The three Dashboard transitions took 0.78–1.53 seconds. These samples
cover only those browser actions. The isolated browser, app and database closed
and the copied app was removed.
[Joined California report](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-k7wg1ch9/review.json)
· [Cleanup](../../../../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-k7wg1ch9/settlement.json).

#### Admin preparation handoff

Ordinary pickup cannot take an assigned case. Only the pilot can end a prior
assignment and record the transfer. Join keeps the current preparer responsible.
A permitted takeover requires current eligibility and capacity. A junior reassignment reserves the
recipient's slot and awaits the designated Admin. After approval the new
assignment, former history, and receipt commit together. See the [pilot handoff](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#preparation-pickup-pilot).

<a id="november-15-2026--staff-case-desk-with-a-full-first-page"></a>
<a id="november-15-2026--staff-case-direct-open-follow-up"></a>

The local [performance record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#application-performance-staff-case-read)
links distinct dated Case measurements and their limits.
See the local [verification record](../../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#case-and-staff-verification-record)
for dated evidence.

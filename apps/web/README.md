# Jambo Finance web

The Next.js app serves Jambo Finance in English and Tanzanian Swahili. It
includes public pages, sign-in, Client Dashboard and Account, Staff Workspace,
and guest support.

## Commands

From the repository root, use Node 24.22.1 and pnpm 12.18.0 as pinned in
[package.json](../../package.json). With dependencies installed and the approved
development settings supplied, build the workspace packages and start Web.

```sh
pnpm install --frozen-lockfile
pnpm --filter @jambo-finance/mail build
pnpm --filter @jambo-finance/case-mailbox build
pnpm --filter @jambo-finance/worker build
pnpm --filter @jambo-finance/web dev
```

Open `http://localhost:3000/en` or `http://localhost:3000/sw`. Rebuild a workspace
package after editing it so Web resolves its current output. The
[runtime profile](scripts/neon-runtime-profile.md) and
[environment contract](../../docs/architecture/ARCHITECTURE.md#deployed-development-environment-contract)
describe private configuration and approved data targets. Use the existing
[checks](#checks-and-operational-boundaries) for validation.

## Route index

Prefix these paths with `/en` or `/sw`. Substitute the actual case, ticket or
article identifier for bracketed segments.

### Public pages

- `/` opens the locale homepage.
- `/home` is the homepage alias.
- `/about` describes Jambo Finance and its founders.
- `/blog` opens the Reading Desk index.
- `/blog/[slug]` opens an article.
- `/help` opens the Help hub and public FAQ search.
- `/tax-estimate` opens the 2026 estimate-input preview described below.

The homepage and its `/home` alias point search engines to the same homepage
for each locale. `/sitemap.xml` lists the English and Swahili Home, About and
Help pages. Add articles once approved for publication. Keep previews and
private routes out. Run `pnpm test home public-shell` to check the sitemap list.
The December 15 isolated Next.js check confirmed one canonical per homepage URL
and six sitemap entries. Warm local HTTP p95 was 142 ms for English, 55 ms for
Swahili and 7 ms for the sitemap, with ten successful requests each.

### `/tax-estimate` — input preview

The bilingual preview checks inputs for the proposed Single, one-W-2 California
example. It shows no tax figures or preparation prices. Amounts stay on the
current page; the separate Support and sign-in links do not carry them.
The page reuses the public shell and controls without a new package.

The separate private calculator compares controlled fictional cases against
Tax Practice's shared checked rows. Every scope fact is required; a missing row
gives no result. It is not called by the visitor page. Its checks import
`estimateExamples2026` from `tests/tax-practice.test.mjs`; application code does
not import tests.

With the pinned Node version and installed dependencies, run
`pnpm test tax-estimate` from the repository root, or select `profile`,
`outcomes`, `examples`, `calculation` or `entry` after the suite name.
Shared public consumers use `pnpm test home entry` and
`pnpm test home public-shell`.

The `entry` section also has an optional integrated mobile audit. Coordinate a
production server and browser window with Monorepo first. Set
`JAMBO_ESTIMATE_AUDIT_ORIGIN` to its explicit loopback HTTP origin,
`JAMBO_ESTIMATE_AUDIT_BUILD` to the matching Next build directory,
`JAMBO_ESTIMATE_AUDIT_OUTPUT` to a raw-output directory under `docs/output/.tmp`,
`JAMBO_ESTIMATE_LIGHTHOUSE_ROOT` to an existing Lighthouse installation and
`CHROME_PATH` to Chrome, then run `pnpm test tax-estimate entry`.
For direct production-loopback audits, native Auth entry uses a separate
approved development server. Set
`JAMBO_ESTIMATE_AUDIT_FUNCTIONAL_ORIGIN` and
`JAMBO_ESTIMATE_AUDIT_FUNCTIONAL_MODE=development`; the report separates its
interaction timings from production Lighthouse.
`JAMBO_ESTIMATE_AUDIT_PHASE=functional` or `lighthouse` runs those phases
separately; compare their source hashes before combining their results.
Use `JAMBO_ESTIMATE_AUDIT_PHASE=public-entry` to check the public header, mobile
menu and contextual links at the same production origin, with 20 warm attempts
per link and language/theme pair.
It checks both languages and themes at phone width, records 20 warm attempts
per interaction and three simulated-mobile Lighthouse runs per profile, and
closes its own browser profiles. It opens Support and sign-in without sending
email, submitting credentials or creating a ticket. Ordinary runs skip it.

Complete tables, final-instruction review, a ProWeb comparison and native
Swahili review remain necessary before public numerical use. The shared public
header and contextual links lead to the preview, which requests no search indexing. Source completion does not
publish or deploy it. The local reference pack's
[estimate scope](../../docs/JAMBO_MVP_LIVING_GUIDE.md#2026-estimate-rule-examples-and-texas-rehearsal)
records Tax Practice's rules and limits.

### Sign-in and account setup

- `/sign-in`
- `/get-help-signing-in`
- `/register`
- `/verify-email`
- `/forgot-password`
- `/reset-password`
- `/challenge`
- `/setup-authenticator`
- `/replace-authenticator`
- `/setup-passkey`
- `/recovery-codes`
- `/setup-complete`
- `/staff-invitation`
- `/spouse-invitation` opens a [private invitation to complete the spouse's section](src/features/authentication/authentication-guide.md#spouse-invitation).

The [Auth guide](src/features/authentication/authentication-guide.md) explains
sign-in, recovery and account setup.

### `/dashboard`

- `/dashboard` shows draft progress and resumes authorized work.
- `/dashboard/intake` starts Intake or opens the draft chooser.
- `/dashboard/tax-filing-cases/[caseId]/intake` opens the selected draft.
- `/dashboard/tax-filing-cases/[caseId]/conversation` opens the case conversation.

### `/account`

- `/account` opens profile and security settings.
- `/account/intake` redirects to Dashboard Intake.
- `/account/tax-filing-cases/[caseId]/conversation` redirects to the same Dashboard conversation.
- `/account/support` lists the client's support tickets.
- `/account/support/[ticketId]` opens a signed-in support ticket.

### `/staff`

- `/staff` opens Staff Workspace.
- `/staff/account` opens profile and security settings.
- `/staff/administration/case-email` opens Case email administration.
- `/staff/administration/invitations`
- `/staff/administration/members`
- `/staff/administration/removal-requests`
- `/staff/work` opens work queues.
- `/staff/work/conversations` lists case conversations.
- `/staff/work/conversations/[caseId]` opens a case conversation.
- `/staff/work/general-support` lists general support tickets.
- `/staff/work/general-support/[ticketId]` opens a general support ticket.
- `/staff/work/intake` lists submitted Intake.
- `/staff/work/intake/[caseId]` opens the selected Intake case for review.
- `/staff/work/intake/[caseId]/spouse-permission` opens the case's spouse permission controls.
- `/staff/work/preparation` opens preparation work.

### `/support`

- `/support` starts a guest support request.
- `/support/[ticketId]` opens the ticket after guest verification.

### Recovery and development preview

- `/preview/slideshow` previews the Auth layout in development.

Unmatched URLs use the global recovery page.

## Intake and document review

<a id="local-w-2-walkthrough"></a>
<a id="general-intake-design-review--november-17-2026"></a>
<a id="2026-single-and-head-of-household-coverage"></a>

Start or resume from [Dashboard](#dashboard). Use the
[Intake workflow and proposed coverage](../../docs/JAMBO_FINANCE_REQUIREMENTS.md#2026-single-and-head-of-household-coverage)
for question scope and the [browser guide](tests/browser/README.md) for the
disposable walkthrough and prerequisites.

<a id="normal-intake-submissions-and-staff-review"></a>

The configured phone Intake keeps Head of Household follow-ups with the
existing person card when there is one listed person. Other households see
the category and applicable home costs on one screen. Clients may leave the
payer and type for the tax team to read from the exact listed 1099 files.
In Review, **Files received** shows each document's check status as it updates.
The client still confirms Send and sees the saved receipt. After Staff takes
the case, Dashboard shows the sent status. **View Send confirmation** opens
the same receipt read-only. Use `pnpm test account browser-review-checks` for
the English and Swahili display with fictional documents and check results.
Use `pnpm test account intake` for saved answers and receipt requests. For the
focused Texas receipt walkthrough, run `pnpm test account browser-guided-intake`
with `JAMBO_ACCOUNT_COMPACT_WORKSHEET_PREVIEW=1` on disposable PostgreSQL and
the trusted document processor profile.

<a id="window-client-intake"></a>
**Window · Client Intake.** The Dashboard and guided Intake share one
Play/Pause button and the client padlock in navigation. The idle warning
shows Keep working and Lock now. Back and Continue belong to the form.
On phones, the panel has an 8 px inset at the default font size. Question
glass uses 76% opacity and 2 px blur. It clears gradually below the heading
on standalone choices. Grouped questions keep an even tint. Answers, errors,
actions, Documents and Review have solid backgrounds. Reduced transparency
and forced colors keep the panel opaque. Short screens, zoom and keyboards
can use normal page scrolling. Steps returns to the original question when
the intervening answers still apply.

The first unanswered Filing screen can advance every ten seconds. Pause
or answering stops it and the same tab remembers that choice without
case details. Other steps start still. Reduced motion and data saving
disable rotation. The records image shows only the lower half of the
remaster, including during fades.

Use the assigned isolated browser with fictional replies for these checks.

- `JAMBO_ACCOUNT_WINDOW_LAYOUT=remasters pnpm test account browser-guided-intake`
  checks responsive delivery, the loading view, controls and photo crops.
  It shortens the slide wait only in the fixture. Use `remasters-wide` for
  tablets and desktop only. The [phone glass and crop check](../../docs/output/.tmp/account-browser/run-KBCHiJ/review.json)
  passed 60 Filing and 20 Household layouts in English and Swahili at
  390×564, 390×844, 834×1194, 1194×834 and 1440×900. Both themes were
  checked on Filing. All 30 folder views excluded the hand. No horizontal
  overflow occurred. Controls were at least 44×44 px. All 18 assets matched
  the manifest. Entry requested one AVIF, and no image loaded while access
  was pending. Across 208 phone text and control samples, minimum calculated
  contrast over black and white was 4.79:1 for the step label and 7.74:1
  for headings.
- `JAMBO_ACCOUNT_WINDOW_LAYOUT=motion pnpm test account browser-guided-intake`
  uses real timers. The [motion and lock check](../../docs/output/.tmp/account-browser/run-wJeJdC/review.json)
  observed a 10.05-second first change, pause on focus, remembered pause,
  reduced motion, data saving, session warning, renewal and manual lock.
  Twenty Play and twenty Pause actions per language at 390 and 1440 px
  gave 160 warm actions with zero failures. The slowest group p95 was
  35.15 ms from click to state change. All four Documents and Review
  checks stayed still.
- `JAMBO_ACCOUNT_WINDOW_LAYOUT=1 pnpm test account browser-guided-intake`
  [checked grouped questions](../../docs/output/.tmp/account-browser/run-ANUREP/review.json),
  200% phone text, errors, reduced transparency, forced colors and Review.
  Across 160 warm Steps actions in both languages at 390 and 1440 px,
  the slowest group p95 was 23.49 ms to open and 109.88 ms to close and
  restore focus. No actions failed.

All 84 Account Intake tests and scoped lint passed. The three isolated
runs used fictional replies with no external requests or browser errors.
Temporary apps and browsers closed. Physical devices, live timing and
real submissions are outside these checks. The earlier navigation
[crops](../../docs/output/.tmp/account-browser/run-dGMrw1/review.json) and
[playback](../../docs/output/.tmp/account-browser/run-mL4Jsc/review.json)
record the prior glass for comparison.

For the first W-2, `JAMBO_ACCOUNT_FRESH_CUSTOMER=1 pnpm test account browser-guided-intake`
uses native signup and Dashboard Start on disposable PostgreSQL, simulated
release storage and the trusted processor profile. Keep the ordinary Staff
handoff option off for this exercise. The [saved browser result](../../docs/output/.tmp/account-browser/run-xcAzDk/review.json#L277)
reopened the exact checked W-2 on the newly created draft and stopped before
Review or Send.

For Journey’s new Texas joint practice case, use the [separate fictional W-2](../../docs/output/.tmp/account-browser/texas-joint-w2-iXfJG4/fictional-2026-texas-joint-w2.pdf)
as the primary filer’s first document. The existing PDF builder used Tax
Practice’s `jointTexasExample2026.primaryW2` for all six amounts. Offline text
extraction and an inspected one-page render confirmed Box 1 at **$60,000.00**,
Box 2 at **$3,843.00**, the practice-only label and blank identifiers. The PDF
hash is `74c85c0f78ba0c07b5e9a65a5d30621e1812c1516755f9fd451a6b4552a3322c`.
The revision-9 report and archived-file generator matched before and after.
The new case setup can select this sample explicitly when Journey is ready.

`pnpm test account account-routes` passed all 25 offline checks. The mounted
route preserved the draft's W-2 receipt with checked uploads available and
ordinary Review disabled. Selecting an ordinary Review adapter adds the UI
capability before the exact case evidence is checked. The offline check used a
Case service stand-in to verify that Account forwards the resulting refusal.
The same route section verifies the separate, throttled document worker wake.

Run `pnpm test account development-upload` from the workspace root to check
the main website's single-draft upload setting offline. It uses fictional
storage and access records. It checks the selected owner, rejects a different
draft or conflicting settings, and keeps development signup restricted.
See the [hosted test prerequisites](../../docs/architecture/DEVELOPMENT_HANDOFF.md#development-upload-selection).

<a id="payer-offer-receipt"></a>
For the [case price handoff](src/features/tax-filing-cases/README.md#preparation-terms-and-start),
the Account client requires the complete ordinary Send receipt and its matching
signed-in viewer. An assigned founder's direct $150 offer uses its own offer ID
as price authority. The Staff path retains a separate founder approval. Both use
the exact returned price, terms and revision for explicit payer acceptance.
The [Account route check](tests/browser/account.test.mjs#L5692) uses the current
Case price model, with fictional service calls. It verified direct and separate
approval, an exact acceptance retry, fresh acceptance after a revised offer and
refusal for a different viewer, stale session or practice receipt. The saved
Send stayed intact.

#### Before ordinary joint Review

The primary filer can record the couple’s intent to file together. In the
configured local rehearsal, the named spouse can sign in, accept the invitation
and save their own income section. Those records establish filing intent,
invitation access and answers. Each required adult still needs their own
engagement acceptance and separate consent for the approved use of their
information. [Spouse walkthrough](../../docs/architecture/DEVELOPMENT_HANDOFF.md#L777)

The ordinary Identity page can show the case creator’s status. Collection is
closed on that route, and the invited spouse has no access there. A retained
reviewer decision and its checked evidence may be reused by reference once
Identity verifies each current person, their permitted Intake purpose and hold
status, and the spouse’s link to the draft. A later Form 8879 practice receipt
has its own scope. [Identity handoff](../../docs/output/form-8879-requirements-preparation-2026-11-07/review.json#L567)

The smallest decision is to approve the exact engagement and separate consent,
the required signers, the permitted identity use and evidence sources, and
name who can record and withdraw the protected Case record. Reuse current,
verified receipts for the same adults, case, terms and purpose where approved.
Collect any missing acceptance from that adult’s signed-in account. Web can
read the authority record. The only writer in the checked source is the
disposable fixture. The approved evidence owner would record or withdraw
authority under the case lock. [Release decision and requirements](../../docs/JAMBO_MVP_LIVING_GUIDE.md#L2030) ·
[Existing Case checks](src/features/tax-filing-cases/README.md#joint-send-and-spouse-access)

The existing Intake route now connects the read-only Case answer to the exact
admitted Client and draft revision. It runs independently of the draft read
and keeps checked uploads, answers and the answer summary available. Account
verified missing, withdrawn and stale evidence with fictional Case responses.
Readmission kept the original W-2 and unsaved edits. Both named checks passed
with 25 Account routes and 83 Intake checks, including the existing named-payer
offer check in the route section. The Review control has yet to use the answer.
Protected Review and Send still recheck authority and exact checked files.

For the [case price handoff](src/features/tax-filing-cases/README.md#L120),
the Account client uses the saved receipt and current signed-in viewer to read
the founder-approved offer. It sends the exact returned offer reference only
after explicit confirmation and preserves the changed-offer error for recovery.
The focused offline check used the mounted Account route and fictional Case
service responses. The offer operations require a case ready for preparation.
The offer controls still need to be connected to a screen.

The
[Texas joint W-2 correction](src/features/tax-filing-cases/README.md#texas-joint-w-2-replacement)
uses the saved submission on its explicitly enabled local app. In the
[in-app rehearsal](../../docs/output/.tmp/joint-w2-app-FnjuQN/proof.log),
the Client uploaded and sent the checked replacement, and assigned Staff
opened the same PNG. The original revision-9 receipt reopened unchanged.

The ordinary private request route checks the saved case and submission,
assigned senior, named recipient and current grants. It can
reopen a saved request while creation and its mail notice are off. An
admitted preview rechecks the exact checked file after reading private
storage.

<a id="ordinary-private-file-request-check"></a>

The December 15 joined check restored the fictional Texas revision-9 W-2
and assigned senior in Staff Review. One ordinary request and one Mail job
survived exact retry. The protected reader returned the named Client's link
for the current Mail attempt. The Client's separate PDF recorded one receipt
and one file-check job. The restricted scanner checked that PDF. Client and
Staff received the same 18,756-byte PNG after Staff received a grant for that
exact version. Unauthorized viewers and withdrawn case access were denied.
The original W-2 and Send record stayed intact.

Run `JAMBO_CASE_ORDINARY_FILE_REQUEST=1 pnpm test cases document-request-reader`
with socket-only disposable PostgreSQL. Use
`JAMBO_DOCUMENT_PROCESSOR_PROFILE` and
`JAMBO_DOCUMENT_PROCESSOR_PROFILE_SHA256` for an approved current signed
scanner profile and its hash. Without a profile the check ends at the pending
file check. The [joined test](tests/database/tax-filing-case-services.test.mjs:13354)
calls the native routes and protected reader, simulates cloud storage, and
runs the saved scan job explicitly. The database and storage were removed
after the run. Automatic wake, mail delivery and browser response timing
remain outside this result. The earlier 12 offline checks cover creation off
and access withdrawn during a preview read.

For Review A, the [archived Texas rehearsal](../../docs/output/.tmp/account-browser/run-4ivty0/review.json)
records the case and receipt IDs, saved revision, selected W-2 version and
source hash. It has no original Client receipt response or saved timestamp.
The Staff replay uses the run end time and recreates the fixture's other
fields. Review of the original Client receipt needs the exact retained
submission and its current authorized Client session. The reader shows the
stored send time and the count from the saved file list.

For the opt-in 2026 Household panel, run `pnpm test account browser-guided-intake`
with `JAMBO_ACCOUNT_NAMED_HOUSEHOLD=1` and both support notice switches off on
disposable PostgreSQL. No scanner or upload is needed. The
[phone-width check](../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-q745ci06/native-automatic-receipts-3ZG4FI/restart-proof.json)
verified an active confirmation, one named custody exception marked Not sure,
the same Save after a lost reply, and the exact result after restart. The
physical phone and tablet handoff remains open.

Use `JAMBO_ACCOUNT_NAMED_HOUSEHOLD=wording` with the same check for the
[Swahili panel and bilingual renewal result](../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-4_97fhpr/native-automatic-receipts-JJXkJw/restart-proof.json).
When the named people changed, both languages asked for confirmation again
and left all three choices unselected. The first draft showed no renewal prompt.

<a id="first-time-household"></a>
Run `JAMBO_ACCOUNT_NAMED_HOUSEHOLD=first-time pnpm test account browser-guided-intake`
with the same two notice switches off. This uses the existing blank fictional
draft, actual Case saves and an isolated database. The
[bilingual phone check](../../docs/output/.tmp/account-browser/run-fbOQms/review.json)
at 390×699 passed blank name, date of birth and relationship on one screen,
first-error focus, applicable follow-up questions, one named custody exception,
and a direct return to Review after a changed name required confirmation again.
Revision 9 retained the other person's exception. Explicit zero dependents saved
revision 10 with no hidden names or active confirmation stamps and reopened with
the document receipt list still empty. The earlier [native attempt](../../docs/output/.tmp/account-browser/run-gGZ1sT/review.json)
exposed the Client's refusal of an otherwise valid zero-person acknowledgement.
The corrected controller accepted only the exact cleared answer with an empty
confirmation envelope. All 84 Account Intake checks passed, including refusal
of stale people, stale stamps, a missing envelope and changed answers, and
retention of an existing file receipt in the isolated controller check. Strict
types, scoped lint and the two new English action labels' Vale check passed.

The final native run used the [Case PostgreSQL setup](src/features/tax-filing-cases/README.md#named-household-confirmation)
after macOS shared memory was full. Twenty warm unchanged returns to Review
measured p95 of 33.72 ms from the click to the visible Review, with no failures.
Actual Save duration, cold entry, live and physical-device timing remain
unmeasured. No upload or Send ran. The [native receipt](../../docs/output/.tmp/account-browser/native-automatic-receipts-5ojVXq/restart-proof.json)
records 10 commands, no handoff and closed resources. The temporary
apps, database, container and tooling were removed. Docker Desktop was returned
to its initial stopped state. The temporary simulated-response check and its
three superseded output folders were removed after the stronger native proof.
Earlier saved-submission immutability is covered by Case's separate check.

The [joined requested-files check](../../docs/output/.tmp/staff-tablet-attachments-EG51Ds/result.json)
verified the title, chooser and unavailable link in both languages, one saved
receipt after reload, and the assigned Staff member's checked copy.

A private request link has a generic title and description. After sign-in,
the recipient sees the saved instruction, requested items and receipts. Use
**Refresh file status** to check progress and **View checked copy** to open an
available checked page in the existing viewer. The
[native recipient check](../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-case-file-instruction-CeM0MV/check.log)
matched the Client and Staff checked images and refused mismatched selections.
The [joined California browser check](../../docs/output/.tmp/account-browser/run-bszZHf/review.json)
verified the generic signed-out link, the instruction after sign-in, the
same receipt after reload, and identical checked images for the recipient
and assigned Staff. A second signed-in Client saw the unavailable message,
and the preview read returned no image.

On a W-2 card, **Retake page** replaces the selected photo and keeps its earlier
receipt. **Add another page** appends to the current form, and **Start a new W-2**
creates a separate statement. On a configured checklist, **Upload file** opens
the chooser for that row and adds the selected file to the draft after fresh
access checks. **Try again** retains the same file and request when the result
is uncertain. A confirmed received-file retry saves its draft entry without
uploading the bytes again. **Scan a page** keeps the camera and its review.
Final **Review and send** remains separate. Review lists selected files in
page order. The server rechecks eligibility and saves the exact answers and
files for Staff.
Use `JAMBO_ACCOUNT_DIRECT_FILE_UPLOAD=1` with `pnpm test account browser-guided-intake`
and the private trusted processor profile for the focused chooser, access,
receipt and retry check. The [current outcome](../../docs/output/.tmp/direct-intake-file-upload-2026-12-07/investigation.json)
records what ran and the limits; physical Android and response-time acceptance
are separate.
Current safe checks enable the checked preview, while prior submissions retain
the versions originally sent. See the [Case guide](src/features/tax-filing-cases/README.md),
[Staff guide](src/features/staff-workspace/README.md) and local
[execution board](../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
for the data contract, dated evidence and current acceptance limits.

The local reference pack records the latest [ordered Form 2 review](../../docs/output/.tmp/w2-form-pages-2026-11-30/selected-form-two-handoff.json),
[checked phone image](../../docs/output/.tmp/secure-upload-review-2026-11-25/case/normal-app-browser/checked-copy-visual-2026-11-30.json)
and [camera tracking and retake checks](../../docs/output/.tmp/account-browser/run-sS2LIc/review.json).
The signed-in review showed both pages in order. Submission and Admin approval
are separate from upload and receipt checks.

## Find the behavior

| Path | Purpose |
| --- | --- |
| [`src/app`](src/app) | App Router pages and mounted APIs |
| [`src/features`](src/features) | Product UI and controllers |
| [`src/server`](src/server) | Admission, transactions and service adapters |
| [`src/database`](src/database) and [migrations](migrations/README.md) | Drizzle schema and versioned changes |
| [`message-catalogs`](message-catalogs) | Locale catalogs |

## Rendering and assets

Public pages use next-intl and the
[shared public shell](src/components/public/page-shell.tsx). Preserve the approved
logo and motion, standard next-themes startup, React-managed theme favicons and
responsive image delivery. The Blog and Help crop references ship with the
[asset licenses](public/licenses). The local
[design system guide](../../docs/design/DESIGN_SYSTEM_AND_BRAND_ASSETS.md)
points to current tokens, shared components and the editable canvas.
In the local reference pack, keep one file per distinct evidence render.
Preserve relative links for names cited in dated receipts and write new
captures to a fresh run directory.

## Checks and operational boundaries

```sh
pnpm test --menu
pnpm --filter @jambo-finance/web lint
pnpm --filter @jambo-finance/web typecheck
pnpm --filter @jambo-finance/web build
pnpm --filter @jambo-finance/web start
```

Use `pnpm test account intake`, `pnpm test staff workspace` and
`pnpm test support guest-controller` for focused coverage. Confirm the fixture
target and prerequisites in the [browser guide](tests/browser/README.md),
including [recovery pages](tests/browser/README.md#paper-trail-recovery-pages),
or the [database fixture guide](tests/database/README.md). See
[database operations](scripts/apply-neon-development.md) for operator checks.

The owner-supplied local `docs/` pack provides design and architecture references.
With it installed, `node docs/scripts/check_architecture.mjs` checks the route
index and links. Runtime, build and CI can run from a fresh clone.

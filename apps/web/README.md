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

On a W-2 card, **Retake page** replaces the selected photo and keeps its earlier
receipt. **Add another page** appends to the current form, and **Start a new W-2**
creates a separate statement. Review lists selected files in page order. The
server rechecks eligibility and saves the exact answers and files for Staff.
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

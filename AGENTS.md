<a id="jambo-finance-opendesign-mode"></a>
# Jambo Finance project instructions

Start at the [current execution board](docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board).
It owns active work, owners, dependencies, leases and acceptance status. The
[architecture guide](docs/architecture/ARCHITECTURE.md) owns enduring technical
policy; dated receipts own only their recorded results. Inspect actual current
source, including uncommitted work. Documentation, filenames and an agent's
rationale do not prove owner approval or implemented behavior.

<a id="collaborative-development-and-learning"></a>
## Scope and collaboration

- Follow the owner's current assignment and preserve separately authorized work.
  Ask about unknown product choices or authority; do not invent them. Finish an
  authorized bounded implementation and its checks without repeated command gates.
- Before a new implementation step, preview the outcome, files, packages, commands
  and meaningful checks, and establish the owner's choice: owner implementation,
  agent implementation or pairing. Existing authorization persists for that step.
- Explain the problem, code flow, consequential choices and verification. Learning
  applies in every mode; hands-on practice is optional. For an owner exercise,
  explain its purpose, prerequisites, command effects and expected result, then
  wait for their result unless asked to take over. Compare pnpm with Yarn Classic
  where useful and distinguish modern Yarn.
- Use one writer/lease for shared runtime builds/tests, package/lockfile changes
  and canvas mutation. Do not restart another chat's process or overwrite its WIP.
  The board records current ownership; a delivered message is not acknowledgement.
- Keep scope small and reviewable. A review or documentation update does not
  authorize application/provider changes, account creation or deployment. Source
  completion, owner acceptance, publication and live tax operations are distinct.

The original instructions and development narrative are preserved in the
[organization baseline](docs/output/source-organization-2026-11-08/AGENTS.before.md)
and [dated handoff](docs/output/source-organization-2026-11-08/DEVELOPMENT_HANDOFF.before.md).
They explain superseded trials; they are not competing current instructions.

## Code ownership and naming

Use documented stable Next.js/React/library behavior. Read the installed Next
`dist/docs/` for unfamiliar APIs and official current sources for material changes.
Keep conventional route files, catch-all handlers and shared helpers when they
clarify responsibility; custom application code is not automatically wrong.
Explain custom machinery and its demonstrated need before adding it. A diagnostic
warning or performance target does not authorize speculative or experimental code.

Keep route entries small; reusable UI lives in `src/features` or `src/components`,
server-only services/adapters in `src/server`, and schema in `src/database`.
Keep application authorization at the service/transaction boundary. Shared UI
must not depend on a route's private implementation. Add a worker/shared package
only when consumed work needs it; do not create placeholders or new tools merely
to enforce organization. Current paths and renames are in the execution board.

Use concise semantic names that identify the actual noun, action and scope.
Directory context should supply meaning without repeated product prefixes.
Distinguish account users, case participants, uploaders and document subjects;
filing status, workflow and jurisdiction outcomes; refunds, balances and fees.
Use camelCase values/functions, PascalCase types/components, kebab-case files and
snake_case database identifiers. Explicit product names use `JamboFinance`,
`jamboFinance`, `jambo_finance` or `jambo-finance`, never abbreviated `Jambo`.
Preserve framework/upstream names, SQL migration history, requirement IDs, public
asset URLs, CSS/data/storage compatibility strings and authoritative design paths.
Do not rename persisted contracts as part of source cleanup.

Keep upstream shadcn source and native imports unchanged. Application styling and
behavior belong in semantic wrappers, theme files and use-site classes. Use
Tailwind's canonical exact equivalents in application-owned classes, keeping
custom values when no exact equivalent exists. Explain rem/theme-spacing changes.

Before building an interaction, inspect existing shared components and installed
framework/library APIs. Extend a consumed semantic component over those primitives
when behavior repeats; do not reimplement modal focus, dismissal, portals, keyboard
navigation or library-owned state. Prefer native form controls for their native
jobs. Keep application authorization, session concealment, revisions and exact
retry policy in the owning feature/service. Document any necessary custom behavior
and verify affected consumers. Follow the
[reusable-component standard](docs/architecture/ARCHITECTURE.md#reusable-component-standard).

## Development data and transport

D-065 selects the same in-scope implemented UI/functions locally, through the
configured ngrok tunnel and on the main website after a successful release,
against the existing **development Neon** database. Keep `next dev` locally and
`NODE_ENV=production` in deployed Docker, separate from data configuration.
Production mode alone must not hide experimental product features. There is no
automatic production-data cutover or default production database/account set.

The temporary server-enforced signup list is exactly:
`codex+founder1@placeq.com`, `codex+founder2@placeq.com`,
`codex+user@placeq.com`, `codex+staff@placeq.com`. Labels confer no roles.
Expose actual implemented routes, never fixture bridges or operator tools.
Preserve Auth/MFA/recovery, revocation, current permissions, CSRF/origin,
secure-cookie and rate-limit controls. Historical closed-route receipts are
snapshots, not a permanent availability policy. Follow the
[environment contract](docs/architecture/ARCHITECTURE.md#deployed-development-environment-contract)
for variable names, private loading, shared-key compatibility and cutover checks.
Never copy private env values, credentials or taxpayer data into chat, Git,
images, browser configuration or public assets.

## Authentication, sessions and data access

D-057 selects self-hosted Better Auth inside Next.js, Drizzle + pg/Neon, SES and
next-intl. Maintained libraries own passwords, factors, recovery and sessions;
do not hand-write credential/recovery systems or add a separate Auth container,
Redis or permissions service. The Auth license/subscription budget is $0;
supporting service consumption is separate. Operator patching, credentials,
backup, recovery and availability remain responsibilities, not library guarantees.

Resolve native request identity before a protected transaction, then recheck the
current session and applicable policy on the caller's connection after lock waits
and before protected completion. Identity/session facts alone do not establish
action assurance, staff eligibility, case participation or signing authority.
Do not invoke default-connection getSession cleanup while holding its session lock,
or infer server revocation from clearing a cookie. Preserve current lock order,
factor generations, exact-batch acknowledgement, retained sign-in references,
expected revisions, idempotency and atomic message/audit writes. See the
[current-user contract](docs/architecture/ARCHITECTURE.md#current-user-guard-and-case-access-handoff).

D-058 selects a five-minute staff idle lock, warning one minute before, an
eight-hour absolute session, and verification within five minutes for founder
original exports. Conceal hidden-tab content, validate current server access
before restoring it, and retain Keep working, Lock now and cross-tab coordination.
Acknowledged revision-safe autosave is a separate selected requirement; do not
claim an existing component implements it. Current client timing, implemented
consumers and remaining recovery/accessibility/device acceptance belong to the
board and source guides. A valid account is not unrestricted staff admission.

Two co-founders may browse retained firm records and obtain separately authorized
original exports, including while preparing. Ordinary preparers/reviewers have
assigned-case preview only. Preserve client own-record access, retention/holds
and the bulk-export restriction. An iframe cannot guarantee no saving/capture.
Identity administration, preparation, document custody and signing are independent
capabilities. Provider evidence does not itself confer any of them; retain the
[identity/signing backlog](docs/JAMBO_FINANCE_REQUIREMENTS.md#661-future-taxpayer-identity-and-signing-acceptance).

<a id="shared-architecture-and-product-references"></a>
## Product and shared staff workspace

The shared parent is **Staff Workspace** at `/staff` within locale routing.
Three visual variants are being studied; no application shell or visual selection
is implied. Use one parent layout/navigation/session contract and one sign-in.
Ordinary staff sees only permitted work. Backend module preparation can proceed
in parallel without building every admin tool first.

Keep tax filing operations/preparer assignments, case-linked conversations,
general account/technical tickets and other administration distinct. Current
case conversation grants/roster/picker do not implement preparation assignment or
a general helpdesk. Founder-only conversation grants are not preparer/reviewer
assignments. Lark DMs/groups remain separate. Use the
[scope matrix](docs/architecture/ARCHITECTURE.md#shared-admin-dashboard-module-boundary).
Founders may contribute alongside assigned staff without silently replacing primary
responsibility; show actual full names and roles. Self-review remains an open
choice unless the owner selects it.

For general support the owner selected intake from verified signed-in users and
email-verified signed-out users; founders and approved general-support staff share
all general tickets. Assigned staff or founders resolve; requesters may reopen
their own tickets. This is selected behavior, not implemented capability. Web plus
SES is a channel recommendation, not an owner-selected implementation.

Use **tax filing case** for the tax-year/service record, **tax filing workspace**
for its screen, **tax filing workflow** for its process and **tax return** for the
prepared artifact. Preserve historical SQL/snapshots/journal and stable IDs.
The [client journey](docs/JAMBO_MVP_LIVING_GUIDE.md#43-client-experience) remains
register/verify, household and filing-status questions, conditional checklist,
secure uploads, corrections/support, reviewed outcome, signatures and follow-up.
Joint filers may invite a separately verified spouse or upload on their behalf;
record uploader and represented participant separately. Upload authority is not
review/signature authority. Professional tax software owns calculations/results.

## Mail, workers and custody

D-063 keeps Lark Starter for employee/shared mail and internal DMs/groups, with
founder-only shared/founder mailboxes. Jambo Finance owns Auth, permissions and
browser-based case history. Clients may reply by portal or ordinary email; full
reply-body copies include a portal CTA. Staff case replies use Jambo Finance;
Lark sends neither transparently use SES nor append case history.

SES application outbound and a separate reply subdomain are selected. S3/SNS/SQS/
Node reply ingress remains a proposed implementation. D-055 keeps durable
PostgreSQL application jobs and a separate supervised TypeScript worker; only the
narrow SES-ingress SQS exception is proposed, without Lambda. Job library/wakeup
policy remain open. Preserve atomic domain/audit/job intent, leases, idempotency,
retry/recovery and failed-job review. Next after-hooks are not a durable queue.

D-064 defers custom feedback administration while preserving tested founder-owned
bounce/complaint handling and suppression before affected live application mail.
An unread queue or SDK acceptance is not delivered/monitored mail. Current Region,
credentials, recipient/alias readiness and actual acceptance belong to the board.
Private S3/KMS tax-document custody remains baseline; support-file custody and
backups require their recorded choice. A roughly 2 GiB normal total on the 8 GB
VPS, with bounded bursts, is a target, not measured capacity or HA. Native apps,
custom staff chat, realtime presence and audio/video are not launch requirements.

<a id="local-design-skills"></a>
<a id="current-design-context"></a>
## UI language, design and assets

Before UI wording or a language audit, use the local
[jambo-language-review skill](.agents/skills/jambo-language-review/SKILL.md).
Ground every label/message in its reader, action, current state and actual product
behavior; use plain semantic wording and truthful claims. Include page/OG/Twitter
metadata, accessible descriptions and visible text inside artwork. Inspect pixels;
translated alt text does not translate artwork. Preserve en/sw catalog and
standard Next metadata/next-intl ownership. Review-only work produces proposals,
not app changes or glossary approval. Use the owner-selected standalone Vale checks through this existing skill for
source-aware editorial feedback; follow its installed configuration/instructions.
Vale does not authorize automatic replacements or approve product/legal truth.
Scores/checks do not establish native/legal approval. Public alpha en/sw is enabled; secure/legal copy retains qualified review.

For design discussion/authoring/refinement read the
[Taste integration/catalog](docs/skills/taste/PROJECT.md), then applicable pinned
skills and companions. Explain concrete application/exclusions, inspect rendered
composition and verify the responsible author's read receipt. For operational work
with no visual scope, record that fact instead of forcing visual rules.

<a id="primary-prototype-canvas"></a>
<a id="opendesign-execution"></a>
<a id="verification-handoff"></a>
Live Prototype Canvas is authoritative, not an old mirror. Read
[its handoff](docs/design/PROTOTYPE_CANVAS.md), relevant product/design brief,
current live source/assets/tokens and latest verification before porting UI.
Use OpenDesign **Local Codex** (`agent: "codex"`) for canvas changes; never switch
to Cloud/BYOK. Preserve the existing primary project/file, four tabs (UI Mockups,
Prototype, Design system, Branding), inspect/copy behavior and one canvas writer.
A separate study or application change does not authorize canvas replacement.
Inspect OpenDesign's focused report first; repeat only missing/failed/invalidated
checks. Sync approved changes with `docs/scripts/sync_prototype_canvas.py` using
`--write --without-zip`, then `--check --without-zip`. Refresh a full portable ZIP
only when requested; otherwise identify it as historical. Publication is separate.

Retain approved Outfit UI/CTAs and original Finger Paint400 greeting, intact official
logo artwork, selected A/Sage vertical homepage, static household explanation,
four journey steps and five visible FAQ answers. Preserve fixed people, finite
midpoint detail reveals and full-exit rearming; late tiles never erase a complete
still. Do not restore rejected glass logo backings or retired Three.js/runtime
rendering. Comparative typography/layout studies do not select replacements.

Keep standard next-themes startup and next-intl navigation/provider/cookie behavior.
One React favicon component owns its three theme-following links; Apple stays static.
Use documented image sources/srcSet/sizes/lazy eligibility and current approved
Next qualities. Preserve prepared-image exceptions and original assets/provenance;
Chrome's selected-theme requests are not a universal no-JavaScript/download promise.
Performance targets do not authorize hidden startup/bootstrap/cache machinery,
experimental settings, audit-only motion or replacing seamless locale navigation.

Use free commercial-use assets with no mandatory public attribution; verify exact
terms. Preserve historical credits/licenses, including ineligible credited studies.
Never erase attribution to evade terms. Lossless claims need decoded-pixel proof;
selected resized/lossy derivatives must be labelled accurately. Offline Sharp work
runs only in a separate disposable tooling workspace, never this repository or
Docker. Keep Next's normal optional Sharp and `allowBuilds.sharp: false`; do not add
a direct Sharp package or revive the historical generator as a workspace command.

<a id="cleanup-after-each-agent-run"></a>
## Checks, evidence and cleanup

Keep page checks in one suite per top-level URL family after the locale segment.
For example, the `/account` suite covers `/account` and its child routes. Use
readable `describe` names for child routes and features so Node's built-in name
filter accepts plain text like `Account intake`. Locale variants and dynamic record
IDs use the same section. Keep checks used across URL families in an existing
shared suite and keep separate fixtures for different runtime or data lifetimes.

Use meaningful checks proportionate to the change; never infer application,
security, native language, device, deployment or field acceptance from filenames,
old tests, a prototype or a passing link check. Preserve raw results/provenance and
report limits. The 97+ measured-profile and broader 99+ Lighthouse goals remain
measurement targets, not approval to alter behavior. Compare like-for-like builds,
routes/themes, tools and throttling; lab TBT is not field INP. Field targets remain
LCP <=2.5s, INP <=200ms and CLS <=0.1 at the 75th percentile.

Keep application builds/CI independent of excluded docs. Non-application studies,
masters, documentation/export tools and generated material stay under local root
`docs/`; use existing `docs/design`, `docs/scripts`, `docs/output` and disposable
`docs/output/.tmp` locations. A fresh clone needs the local reference pack supplied
separately. No new report hierarchy is needed for routine changes.

Clean only this run's proven unused temporary/generated material after checking
active owners/references. Preserve source, approved assets, masters, licenses,
useful evidence, historical SQL/hashes and recovery material. Do not sweep other
chats' work or treat `.tmp`, old dates or unrouted code as proof of disuse. The
exact pre-replacement restoration ZIP is missing; never claim it recovered or
substitute another archive. Retain the reference-repair record's unavailable-evidence
qualifications. Generated exports require refreshed source hashes and rendered
review before sharing as current. Record meaningful cleanup and unresolved items
briefly in the handoff.

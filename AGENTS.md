<a id="jambo-finance-opendesign-mode"></a>
# Jambo Finance project instructions

## Start here

Read the [execution board](docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
for current scope, owners, leases, dependencies and acceptance. Inspect actual
source, including uncommitted work. The [architecture guide](docs/architecture/ARCHITECTURE.md)
owns standing technical policy. Dated receipts record only what was checked.

<a id="owner-controlled-vps-access"></a>
## Owner-controlled VPS access

- The owner alone operates the VPS. Agents, subagents and background tasks must
  never connect directly, including read-only SSH, polling, remote commands,
  file transfers, tunnels, remote Docker and provider terminals. Do not use
  wrappers, other chats, CI jobs or an SSH agent to bypass this. Do not read,
  retrieve, copy or use VPS credentials. Earlier access grants no authority.
- Preserve the approved restricted GitHub Actions deployment and the owner's
  login tools. Do not dispatch CI as a workaround or change its secrets, keys or
  permissions. The owner alone handles credential rotation and server access.
  GitHub Git operations and separately authorized local AWS CLI work are allowed
  in scope. Use the selected AWS profile and Region.
- Verify releases through public proxied HTTPS routes and assets. Do not bypass
  Cloudflare or add hidden diagnostics. Give the owner any needed VPS commands
  and use their sanitized evidence. Public HTTP cannot establish an exact image
  digest, private configuration, rollback or a green Actions run.

<a id="collaborative-development-and-learning"></a>
## Scope and collaboration

- **Project-wide response time.** Every implementation chat and subagent targets
  **p95 below 2.0 seconds** for each ordinary warm user-facing flow across the
  public site, sign-in and recovery, Client, Staff and Admin. Apply this to
  existing and new workflows. For affected flows, use existing named suites and
  record comparable browser timings, sample counts and failures in the owning
  workstream. Report missed or unverified targets at handoff. Preserve security,
  correctness and accessibility. Follow the
  [interactive measurement contract](docs/JAMBO_FINANCE_REQUIREMENTS.md#interactive-response-time).
- Before a new implementation step, preview the outcome, files, packages,
  commands and meaningful checks. Establish whether the owner implements, the
  agent implements, or both pair. Complete authorized work and checks without
  repeated gates. Explain consequential choices and verification.
- Preserve other chats' work. Use one writer for shared builds/tests,
  packages/lockfiles and canvas changes. Consult the board before using a shared
  resource. A sent message does not establish a lease. Keep owner exercises
  optional, with prerequisites, effects and expected results explained in advance.
- Resolve unknown product choices with the owner. Keep source completion, owner
  acceptance, publication, deployment and live tax operations separate.

## Code ownership and naming

- Keep Next route entries small. Put reusable UI in `src/features` or
  `src/components`, server services in `src/server` and schema in `src/database`.
  Shared UI must not import private route implementation. Read installed Next
  `dist/docs/` for unfamiliar APIs and official sources for material changes.
  Add abstractions, dependencies and worker/shared packages for demonstrated use.
- Search existing functions, components and supported native or installed-library
  APIs before implementing. Reuse the owning implementation or extend its public
  API for a demonstrated consumer. For UI, use native controls where they fit,
  then check existing wrappers and compatible official shadcn components or their
  maintained primitives. Keep upstream shadcn source and imports intact and put
  application variants in the consumed wrapper. Before adding custom behavior or
  a dependency, identify the closest existing option and the gap. Verify affected
  consumers and preserve accessibility and domain boundaries. Use exact Tailwind
  equivalents where available and explain spacing changes. Follow the
  [reusable component standard](docs/architecture/ARCHITECTURE.md#reusable-component-standard).
- Name things by role, action and scope. Use camelCase values/functions, PascalCase
  types/components, kebab-case filenames and snake_case database identifiers.
  When naming the product use the full Jambo Finance form for that convention.
  Preserve persisted contracts, migration history, IDs, URLs, storage/CSS/data
  strings and design paths. See [semantic naming](docs/architecture/ARCHITECTURE.md#32-semantic-naming-conventions).

## Data and authorization

- D-065 keeps in-scope local, ngrok and successfully released main-site behavior
  on the same restricted development Neon target. Keep local `next dev` and
  deployed `NODE_ENV=production`. Use the exact server-enforced signup allowlist
  in the [environment contract](docs/architecture/ARCHITECTURE.md#deployed-development-environment-contract).
  Labels grant no role. Keep fixture bridges and operator tools private, and
  preserve native Auth, session, CSRF/origin, cookie and rate-limit protections.
  Production data cutover needs separate approval.
- Keep Better Auth, Drizzle + pg/Neon, ZeptoMail and next-intl in their selected
  boundaries. Maintained libraries own credentials, factors, recovery and
  sessions. Keep resource authorization in the owning service/transaction.
  Resolve identity before opening the transaction, then recheck current policy
  on its connection after lock waits and before completion. Preserve lock order,
  factor generations, exact acknowledgements, retained sign-in references,
  revision checks, idempotency and atomic message/audit writes. Avoid default
  connection session cleanup while holding that session's lock.
  Follow the [current-user contract](docs/architecture/ARCHITECTURE.md#current-user-guard-and-case-access-handoff).
- Follow current D-058 timing by role in the [Auth decisions](docs/architecture/ARCHITECTURE.md#1-current-decisions-and-superseded-choices).
  Conceal hidden-tab content and require current server admission before restoring
  it. Preserve Keep working, Lock now and cross-tab coordination. Autosave needs
  separate revision-safe acknowledgement. Clearing cookies does not prove revocation.
- Preserve private S3/KMS custody, client own-record access, retention and holds.
  Ordinary preparers and reviewers get assigned-case preview. Co-founder original
  exports need separate authority and recent verification. Preserve bulk-export
  limits. Identity review, upload, preparation, custody and signing need distinct
  grants. Use synthetic fixtures and keep secrets and taxpayer data out of chat,
  Git, images, browser config and public assets.
  See [document security](docs/architecture/ARCHITECTURE.md#5-document-security-and-processing)
  and the [identity/signing backlog](docs/JAMBO_FINANCE_REQUIREMENTS.md#661-future-taxpayer-identity-and-signing-acceptance).

<a id="shared-architecture-and-product-references"></a>
## Product and operations

- Use one Staff Workspace at locale-scoped `/staff` with a shared layout,
  navigation, sign-in and session contract. Keep preparation assignments,
  case conversations, general tickets, identity review and staff administration
  distinct. Check the [scope matrix](docs/architecture/ARCHITECTURE.md#shared-admin-dashboard-module-boundary)
  for current authority, signed-out ticket proof, assignment and reply rules.
  Preserve named roles and responsibilities. Follow the
  [client journey](docs/JAMBO_MVP_LIVING_GUIDE.md#43-client-experience) and distinguish
  tax filing case, workspace, workflow and return. Professional tax software owns
  calculations and results.
- Keep Lark internal mail/DMs separate from Jambo Finance records and ZeptoMail
  notices. Preserve durable PostgreSQL jobs, supervised TypeScript workers,
  atomic job intent, leases, idempotency and recovery. D-063 designs separately
  scoped read-only Lark polling with domain-owned writes and no SQS or Lambda. Follow the [worker](docs/architecture/ARCHITECTURE.md#6-workers-and-realtime-growth)
  and [mail rules](docs/architecture/ARCHITECTURE.md#61-support-and-attachment-direction),
  including founder-owned bounce/complaint handling and suppression before affected
  live mail. Provider acceptance does not prove delivery.

<a id="local-design-skills"></a>
<a id="current-design-context"></a>
## Language, design and assets

- Write progress updates, final replies and handoffs in clear, conversational
  English unless the user asks for another language. Answer the question first.
  Name the action, result and remaining uncertainty in terms the reader knows.
  Check singular and plural, preserve established project terms and exact
  technical details where they matter, and distinguish what you verified from
  what you inferred. Give subagents the same writing guidance.
- Before UI wording or a language audit, use [jambo-language-review](.agents/skills/jambo-language-review/SKILL.md)
  and its selected Vale workflow. Review actual EN/SW behavior, metadata, accessible
  descriptions and visible artwork text. Keep qualified review for secure/legal copy.
- For design work read the [Taste catalog](docs/skills/taste/PROJECT.md) and the
  applicable pinned skills. Inspect the rendered composition and the author's
  read receipt. Preserve approved homepage typography, artwork, layout and motion.
  See [rendering and assets](apps/web/README.md#rendering-and-assets). Keep supported
  next-themes/next-intl behavior, the React-owned theme favicons and approved image
  delivery. Performance goals do not authorize hidden startup code or audit-only motion.
- Use free commercial-use assets without mandatory public attribution. Verify
  exact terms, preserve original artwork, credits and licenses, and label
  derivatives accurately. Lossless claims need decoded-pixel proof. Use Sharp tooling
  only in a disposable external workspace. Keep Next's optional Sharp and
  `allowBuilds.sharp: false`. Do not add a direct dependency or workspace generator.

<a id="primary-prototype-canvas"></a>
<a id="opendesign-execution"></a>
<a id="verification-handoff"></a>
## Prototype Canvas

Read the [live canvas handoff](docs/design/PROTOTYPE_CANVAS.md), relevant brief,
current live source and latest checks. Edit the authoritative existing canvas
through OpenDesign **Local Codex** (`agent: "codex"`). Preserve one writer, the
four tabs, inspect/copy behavior, editable source and linked assets. Read the
focused author report before repeating missing or invalid checks. Sync approved
changes with `docs/scripts/sync_prototype_canvas.py --write`, then `--check`.
Generate an archive only on request. Publication is separate.

<a id="cleanup-after-each-agent-run"></a>
## Checks, documentation and cleanup

- Each workstream may maintain one test file and one lightweight, searchable
  text reference. Chats on the same workstream share those files. Record the
  chat title or ID and owning paths on the execution board. Put shared material
  in the existing owners' guides and suites. Register distinct new workstreams
  in the project-local
  [file-cap hook](.codex/hooks/project-file-cap.py) before creating files.
  The hook applies to Codex shell and editor actions.
- Keep each README a brief guide to purpose, setup, usage, and named checks.
  Link the owning instructions and evidence. A shared README can serve as the
  workstream reference without accumulating run journals.
- At closeout, update one existing outcome with the result, tested scope, and
  meaningful limits. Remove superseded notes in the same edit. Retain an
  intermediate attempt only when it records a distinct finding, changes a
  decision, explains an open problem, or supports recovery. Link the existing
  evidence once. Keep held files and unique records subject to their owners'
  retention and recovery requirements.
- Extend the owning `.test.mjs` with named sections and reuse fixtures where
  setup fits. Keep one page suite per top-level URL family after locale. The
  `/account` suite includes its child routes, locales and record IDs. Keep
  shared checks in existing shared suites and different fixture lifetimes separate.
- Before adding a check or instruction, search the owning sections and related
  suites or guides. Extend the closest case, fixture or paragraph. Add a new
  case when it exercises a distinct behavior or boundary. Link to guidance
  that already has an owner. In the same edit, remove superseded commands,
  instructions and redundant assertions after verifying equivalent coverage.
  Preserve named selectors, active links, and unique dated evidence.
- Before adding cases to a maintained developer or tester CLI suite, add its
  opt-in menu if missing. Reuse the existing runner and few package scripts.
  Make each section directly runnable by name for scripts and CI. Document the
  command, prerequisites and expected result in the owning guide.
- Index page docs by top-level URL family, with named child sections and links
  to shared guides. Keep active status on the board, standing policy in its
  owning guide and unique historical evidence in its referenced record.
- Keep builds/CI independent of excluded `docs/`; supply the local reference pack
  separately for fresh clones. Use existing `docs/design`, `docs/scripts`,
  `docs/output` and disposable `docs/output/.tmp` locations.
- At the end of each run, review the files and resources created or changed by
  this workstream. Stop owned fixtures and remove temporary output and redundant
  artifacts only after checking ownership, references and coverage or evidence.
  Preserve held files, other owners’ work, source, approved assets, masters,
  licenses, unique evidence, migration history and recovery material. Record
  meaningful removals and anything still pending in the owning record, with
  active blockers on the board.
- The exact former restoration ZIP is unavailable. Keep that qualification and
  never substitute another archive for it. Refresh source hashes and inspect
  renders before sharing current exports.

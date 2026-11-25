# Browser and transport reviews

This directory contains route suites and reusable browser fixtures. The default
page run checks controllers and HTTP transports with synthetic responses. Named
browser and PostgreSQL sections have their own fixtures and prerequisites. See
[Database checks](../database/README.md) and
[Auth checks](../../src/features/authentication/authentication-guide.md#verification).

## In-memory case conversation preview

From the repository root with installed workspace dependencies:

```sh
pnpm test cases conversation-preview
```

Optional `--port NUMBER` selects the loopback port. `workspace-host.mjs` creates a
temporary Next app outside the repository, reuses installed dependencies and the
saved feature components, and supplies synthetic operations. The temporary app
owns its aliases/font/PostCSS source declarations; product config is not rewritten.
Its child receives a small environment allowlist, not app/database/AWS credentials.
Ctrl-C/TERM stops the owned host and removes its temporary files.

Developer account/access/theme/locale controls are outside product UI. They do not
authenticate real people or prove database permissions, email delivery, tax-document
safety, deployed browser policy, visual selection or native Swahili approval.

## Connected native Auth and cases

The [connected launcher](../database/synthetic-browser-run.test.mjs) mounts the saved Auth forms
and calls Better Auth, session policy and tax filing case services. Its account
menu supplies synthetic inputs and tracks requests. The browser's native
sign-in cookie selects the identity. The launcher captures mail locally.

### Disposable flow

From the repository root, with installed dependencies and the
[PostgreSQL server tools](../database/README.md#disposable-source-and-migration-checks):

```sh
pnpm test synthetic-browser connected --disposable
```

Use this mode for current connected tests. It creates a private PostgreSQL
cluster with a Unix socket and separate migration, runtime and founder operator
roles. It applies the registered migrations and checks that the current schema
matches the latest snapshot. Resolve any mismatch before testing. The runtime
accepts only its own database handle. The Workspace membership read used by
session policy grants no Workspace admission or write rights.

Open the printed `http://localhost:<port>` URL and keep that origin for cookies.
The launcher prints the path to a private `browser-inputs.json` file with mode
`0600`. It contains the synthetic password, verification codes and TOTP URIs.
Keep those values out of screenshots, logs and commits.

### Restricted Neon development flow

This mode writes synthetic records to the reviewed development database. Use it
only with separate authorization, the pinned plan, an empty reviewed baseline,
and other application writers stopped for the duration:

```sh
pnpm test synthetic-browser connected --neon-development \
  --plan /ABSOLUTE/REPOSITORY/docs/output/neon-pg18-rehearsal-2026-11-07/proposed-neon-plan.json \
  --secrets /ABSOLUTE/REPOSITORY/.env.neon-development-roles.json
```

The launcher uses the application's configured pg/Drizzle adapter. The reviewed
endpoint, database, role, TLS, schema, migration history and grants must match.
It requires an empty fifteen-table baseline and an exclusive lease before any
writes. Only the four planned synthetic actors can be prepared. Mail stays in
the capture transport. Live signup and delivery require separate provider checks.

Shutdown drains active operations and closes the runtime before cleaning up
recorded IDs. Ambiguous receipts are rediscovered using exact planned addresses
or the case creation UUID. Cleanup checks foreign references, refuses unowned
rows and verifies the empty baseline and unchanged preflight before releasing
the lease. Keep other writers stopped until cleanup finishes. Retain the private
manifest if cleanup fails.

### Held owner-local mode

`pnpm test synthetic-browser connected --preview` reads metadata from the
existing owner-local database. The [local operator guide](../../scripts/prepare-local-tax-filing-cases.md)
pins the older 0007 history, schema and grants. Use `--disposable` for current
browser tests. The held `--apply` path needs a reviewed current migration and
runtime role before reuse. The older `tax-filing-case-local` launcher is retired.

### Browser walkthrough

1. Select each planned founder, client and staff account. Enter the synthetic
   name, address and private password in the real signup form.
2. Enter the captured code from the private inputs file into the verification
   form. The fixture button submits the same code without exercising the input.
   Confirm verification returns `status: true` and `token: null`, then sign in.
3. Enroll TOTP, verify a current code and acknowledge the exact recovery batch.
   Skip optional passkey enrollment for this walkthrough. Use native sign-out
   and sign-in to change identities.
4. Once all four accounts are ready, sign in as the first founder to prepare the
   synthetic founder pair and support-only staff. The client's own session
   creates the tax filing case.
5. Assign the ordinary staff member as primary support with the founder picker.
   Sign in as that staff member, confirm access and send a reply.
6. Check the idle warning, Keep working, expiry and full sign-in to resume.
   Use Lock now, check concealment and test a second tab and the absolute
   deadline. The fixture can withhold a lock response to exercise reconciliation.
   A withheld response leaves the outcome uncertain until it is checked.

The disposable deadline controls age only the current synthetic sign-in policy
row through fixed server-side transitions. The test-only client adapter projects
out internal roster fields and uses the client's current membership. It
conceals on hidden views and binds a retry to the same principal, body, key and
membership revision.

### Session and cleanup boundaries

See the [Auth session contract](../../src/features/authentication/authentication-guide.md#current-session-facts-versus-resource-access)
and [Case service guide](../../src/features/tax-filing-cases/README.md#the-backend-is-retained) for factor,
resource and transaction checks. Idle limits are 30 minutes for founders and
Admins, five for ordinary staff, and 15 for clients. Each warns in the final minute.
The absolute limit is eight hours. Polling, status reads and autosave do not
renew activity. A timing profile grants no case or export authority.

The private Next host checks loopback Host and Origin, methods, body sizes and
its server-only capability. The child gets no database password or Auth secret.
The runtime checks source hashes and captures mail only for planned synthetic
recipients. The [disposable database](disposable-case-database.mjs),
[browser flow](disposable-browser-flow.mjs), [runtime](local-auth-runtime.mjs)
and [host](workspace-host.mjs) own their separate checks.

Stop the launcher with Ctrl-C or terminate its printed PID. The disposable mode
drains requests, stops and removes its cluster, and removes the temporary app
and private inputs. Safe counts and cleanup status go under
`.local/connected-auth-case-*`. If cleanup fails, inspect that private scope.
Keep cleanup confined to the owned target and recorded IDs.

### Dated browser results

- **November 7, 2026.** The disposable run covered four account setups,
  assignment, a reply, idle warning and expiry, lock reconciliation, the
  absolute limit and two-tab concealment. The desktop run used a 1280px
  viewport. The narrow viewport override did not take effect. See the
  [execution board](../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
  and the [earlier 0007 checkpoint](../../../../docs/output/connected-auth-case-flow-2026-11-07/checkpoint.md).
- **November 8, 2026.** The explicit Neon run covered the four synthetic
  account setups, captured verification mail, client case creation, founder
  assignment and staff reply with exact retry. A fresh client session saw each
  message once. Cleanup restored the empty baseline. See the
  [Neon checkpoint](../../../../docs/output/neon-browser-flow-2026-11-08/checkpoint.md).

These results describe the tested snapshots. Physical-device passkeys, live
mail, language and accessibility acceptance, tax document custody and signing
remain separate checks.

## Focused automated checks

Keep page checks in one suite per top-level URL family after the locale segment.
Child routes, locales, and dynamic record IDs share the same file.

| URL family | Suite | Route sections |
| --- | --- | --- |
| `/` and `/home` | `home.test.mjs` | Homepage entry |
| `/dashboard` | `dashboard.test.mjs` | Dashboard draft actions, Dashboard session recovery |
| `/account` | `account.test.mjs` | Account home, Account intake, Account case conversation |
| `/staff` | `staff.test.mjs` | Staff workspace, Staff case list, Staff case detail, Staff identity route |
| `/support` | `support.test.mjs` | Guest support and shared signed-in ticket clients |

Run `pnpm test` from the repository root to check the five page suites.
Use `pnpm test --menu` to choose a suite and section in a terminal, or pass the
names directly. Use `pnpm test --help` to list the selections.

```sh
pnpm test home entry
pnpm test dashboard
pnpm test account intake
pnpm test staff case-detail
pnpm test support guest-http-client
```

The homepage suite checks the shared entry action, including the signed-out
fallback, the admitted Dashboard link and the setup continuation. The Dashboard
suite checks the single authorized Dashboard read, concealment during a pending
return, late lock responses, draft retry, and exact start and resume handoff.
Use `pnpm test dashboard recovery` for the read and session checks or
`pnpm test dashboard drafts` for the draft and navigation checks. These checks
use synthetic responses and require no database setup.

Run `pnpm test account identity-route` and `pnpm test staff identity-route`
for the offline route and transport checks. These use injected service fixtures
and exercise admission, request validation, and private responses.

Select the server and PostgreSQL sections explicitly from the repository root.
The database sections require the [PostgreSQL server tools](../database/README.md#disposable-source-and-migration-checks).

```sh
pnpm test account account-policy
pnpm test account account-profile
pnpm test account account-routes
pnpm test account passkey-management
pnpm test account intake-db
pnpm test staff session-policy-routes
pnpm test staff session-controller
pnpm test staff workspace-db
pnpm test support-http guest-proof
pnpm test support-db signed-in
pnpm test cases http
```

Use `pnpm test support signed-in-controller` and
`pnpm test support signed-in-http-client` for the shared Account and Staff
ticket client. The rendered browser drivers exercise the distinct Staff,
Account and guest route entries.
The Staff suite's session-controller and session-policy route sections cover
the shared session boundary. Confirm the selected section appears in the output.

The case controller tests stale responses, concealment, account switches, pagination
and exact retry; client tests serialization/safe errors; server handler tests
origin, bounded body and resource-policy dispatch. Staff controller/client/handler
tests cover different sides of the session-control boundary. These checks are not
substitutes for actual PostgreSQL lock/revocation races or rendered browser/device
acceptance. Their source loaders are fixture infrastructure, never application code.

The connected fixture reads codes from captured synthetic email. The code capture
assertions live in `tests/authentication/authentication-client.test.mjs`.
`disposable-case-database.mjs`, `disposable-browser-flow.mjs`, `local-auth-runtime.mjs`
and `neon-auth-runtime.mjs` have distinct target/lifecycle ownership; do not merge
those authority checks merely to reduce file count.

Record actual viewport, language/theme, source/build and native-versus-simulated
behavior. Pure/controller tests do not establish keyboard/assistive technology,
physical passkeys, live mail, performance or production readiness. Preserve cleanup
failures and exact recovery scope; never truncate an existing application database.

### Account browser checks

A separate disposable preview exercises saved-passkey controls with synthetic
keys. From the repository root, run
`pnpm test account passkey-preview`, open a printed locale
URL, and stop it with Ctrl-C. This preview uses a loopback fixture for rename,
removal, and pagination. Native passkey ceremonies use the device workflow.

From the repository root with the workspace dependencies, local reference pack,
and Chrome, Edge, or Chromium installed, select an Account browser section in
`pnpm test --menu` or run it by name.

```sh
pnpm test account browser
pnpm test account browser-keep-working
pnpm test account browser-session-retry
pnpm test account browser-intake-recovery
pnpm test account browser-password-reset
pnpm test account browser-access-layout
pnpm test account browser-auth-access-layout
pnpm test account browser-mobile
```

`pnpm test account identity-preview` prints preparation status. Add `--run` to
open the disposable identity panel.

The runner opens a disposable loopback app with actual Dashboard, Account and
Intake components and fictional HTTP responses. The warning check clicks
Keep working on desktop and phone, verifies the current sign-in ID and revision,
and checks for layout shift. It also verifies that clicking Lock now conceals
Account without renewing activity. The retry check fails one session read,
holds the Profile response during Retry, and checks the skeleton, concealment
and return of the same profile and saved passkey. The access layout check holds
the first Dashboard response and switches real Chromium tabs on Dashboard and
My account. It records shifts from before departure through reveal, checks
scroll and focus while access and saved passkeys are pending, and verifies
concealment and retry after a denied response. It also checks sticky Dashboard
navigation during page scroll and opens the routed Case conversation with
fictional HTTP responses. The test checks that Send starts in view at a
simulated 390 × 540, history scroll leaves the page still, tab return
conceals the composer, and leaving detail releases the height constraint.
It also covers the 320 px and 2× zoom scroll fallbacks. The signed-in Support
suite checks its own detail route. The Auth access layout check uses
the same prerequisites and fictional responses to verify the authenticated
setup panel stays concealed and in place until its status returns. It also
checks a signed-out response leads to sign-in. The mobile section
checks English and Swahili in both themes at 320×568 and 390×844, including page
overflow, the heading position and the 44px Lock now control. The complete
browser run also covers the wider layouts, Dashboard Resume, and direct Intake
entry and hidden-tab return. The Intake tests expect one combined access and
draft request on direct entry and return, a concealed form until admission,
and the same request ID on a deliberate retry of an unconfirmed Save. A held
Save verifies that the trusted form gesture renews activity after the receipt.
The Intake recovery section reopens the same case-specific Dashboard URL
after synthetic sign-in and MFA on a phone. It also verifies that a changed
viewer falls back to Dashboard without reopening the earlier viewer's draft.

The password reset section opens the inline Account Security panel in desktop
English and tablet-width Swahili. It checks that opening and canceling stay in
Account, the verified address is fixed, and explicit submission makes one native
request with the localized reset callback. The synthetic responses cover an
acknowledged request, throttling, an unconfirmed response and a response received
after Account conceals the panel. The fixture sends no email.

Expect each run to print its own evidence directory under
`docs/output/.tmp/account-browser/`. `review.json` records the
checks and source hashes. Layout runs include screenshots. The launcher closes
its browser profile and removes its temporary app when the run ends.

### Composed conversation layout acceptance

Use the exact combined Staff, Dashboard, Case and General Support source. Record
the revision and any consumed uncommitted files. Confirm one runner owner and an
isolated check window with the Staff Workspace, Client Account, Case and General
Support owners on the [execution board](../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#priority-support-experience-follow-up--november-12).
Use synthetic records only. Keep the reference pack available and any generated
evidence in the owned disposable copy, especially the General Support driver's
fixed report path. Close owned browser profiles, servers and the disposable
database at the end.

Run the common acceptance checks on each signed-in detail. Route paths below
start after `/{locale}`.

| View | Detail route | Existing runner |
| --- | --- | --- |
| Staff Case | `/staff/work/conversations/[caseId]` | Disposable Case host. Focused sections `pnpm test staff case-list` and `pnpm test staff case-detail`. |
| Client Case | `/dashboard/tax-filing-cases/[caseId]/conversation` | Same disposable Case host. Focused section `pnpm test account case-conversation`. |
| Staff General Support | `/staff/work/general-support/[ticketId]` | Signed-in General Support flow driver and `pnpm test support signed-in-controller`. |
| Requester General Support | `/account/support/[ticketId]` | Same signed-in General Support driver and controller checks. |

Run these commands from the repository root of the pinned candidate during
that window. The candidate must include the updated Case host that mounts the
Dashboard route and the Account runner's named access-layout and Intake recovery
sections. Install the candidate's workspace dependencies and local reference pack
before running. The Case host also needs the
[local PostgreSQL tools](../database/README.md#disposable-source-and-migration-checks).

```sh
pnpm test cases conversation-host --preview
pnpm test cases conversation-host --run
pnpm test support browser-signed-in --run --flows-only
pnpm test account browser-access-layout
pnpm test account browser-intake-recovery
```

The `--preview` command prints the plan. Open the `--run` command's loopback URL
to exercise the actual Staff and Dashboard frames and Case detail with native
fixture sessions, disposable PostgreSQL and fake mail. Use only this disposable
mode for composed Case acceptance. The separate [in-memory Staff preview](#in-memory-case-conversation-preview)
has 31 alternating messages, an empty case and an access-revocation control for
quick checks of the conversation on its own. Use the founder's authorized grant removal
for Staff Case revocation, the fixture's membership removal for client Case
revocation and its server session revocation while the stale cookie is still
present. The host uses placeholders outside its Case routes. Verify normal
document scroll on actual Staff Overview and Members and Dashboard and Intake
separately, along with the legacy Account Case URL's same-case Dashboard redirect.
For the four-view UI projection, keep the Case notification renderer and Case
reply catalogs from `b78898b` with the compatible Mail validator and fake worker
built from the projection. Open the canonical Dashboard conversation directly.
Check the legacy redirect on a fixture that mounts the actual legacy route.
Canonical email links and compatibility with queued payloads have separate
acceptance owned by Case and Email.

The General Support driver mounts signed-in Staff and Account ticket details
with synthetic HTTP responses. Move its bounded-detail return probe from
document scroll to history scroll and run real tab return in both Staff and
requester views. Include an open and a resolved ticket. Guest ticket proof
stays on its own flow and fixture.

For signed-in ticket detail, check one contextual Back to the authorized
requests or Staff inbox list in the same compact header as subject, reference
and status. Keep the Dashboard destination reachable from the Account masthead
at every width and the Dashboard link on the Support list. Check Refresh in
the header or Details and preserve its focus behavior. While loading, reserve
the same heading space with generic content. On denial, keep the subject,
reference, status and history concealed. Verify the heading and composer with
the phone keyboard open. Keep Intake navigation in its existing flow.

On admitted Staff Case and ticket details, verify the
[`data-workspace-detail-slot` contract](../../src/features/staff-workspace/README.md#routes-and-module-integration).
At scale 1, check both sides of the 16 rem remaining-height threshold after
the real navigation, session controls and padding. Below it and during pinch
zoom, verify document flow keeps the composer and controls reachable without
clipping. Run the Case and signed-in General Support checks serially against the
same pinned source in the agreed window.

If the native Case fixture fails at `initdb` on macOS, run the existing harness
in one disposable Linux environment with Node, Linux-native dependencies,
PostgreSQL tools and a browser. Build Mail and the worker in that copy. Keep
the original Unix-socket, owner and restricted-role checks and the loopback
operator bridge. Close all owned browser, server and database processes after
the run.

| Check | Expected result |
| --- | --- |
| Heading and authorized actions | Each detail has one compact heading with its actual case reference or ticket subject and reference, plus visible status. Check long localized labels and subjects, actual sender names where authorized, and unavailable-name behavior. Keep Reply, Send and retry reachable when applicable. Confirm that assignment, resolve and reopen appear only when allowed. |
| Empty, short and multi-page threads | Start with zero or a few messages, then load enough to cross the fixture's page size and overflow the viewport. Include both authors, multiline text and an unbroken string. The current viewer's messages align right, other messages align left, and both show sender and time. Check both views, including distinct clients with the same role. No horizontal overflow or unnecessary short-thread scroll. |
| Navigation, history and paging | Verify one named, keyboard-focusable history scroller for populated threads and one composer below it. Where the controls fit, wheel, touch and keyboard scrolling move the history while its outer detail, page, heading and composer stay stable. Check both boundaries. A separate queue may scroll independently. Loading another page or appending a reply retains order, produces no duplicate rows and keeps the visible message anchored. Verify pagination labels against the forward cursor and gap-fill behavior. Normal non-thread pages still scroll. At a short height, verify the agreed outer-scroll fallback keeps controls reachable. |
| Mobile browser and keyboard | Check 1440×900, 768px tablet, 390×844 and 320×568 with EN/SW and light/dark coverage. On physical iOS Safari and Android Chrome, focus the composer, type, dismiss and reopen the keyboard. The caret, Send, navigation and session controls remain reachable, including with a session warning. Record visual viewport and any browser-induced pan. A resized Chromium viewport covers reflow only. |
| Real tab return and focus | In each view, switch to a second browser tab and confirm the conversation tab becomes hidden. Hold admission and the selected thread response separately on return. Protected history, drafts and contextual details stay concealed and out of the tab order until current viewer and resource admission. A list also needs its own current admission. Preserve the allowed scroll anchor. Exercise Tab, Shift+Tab and Page Down. Verify focus reaches an appropriate visible target on return or denial and stays put on background updates. |
| Lock, revocation and viewer change | Exercise the real Lock now control. Separately revoke the session, revoke the conversation grant with the shell session still valid, and switch the viewer while the old tab is hidden. Release a held old response after each transition. No old message or draft reappears. Session denial makes no new thread request. Resource denial leaves the admitted shell usable. Only an authorized return can reopen the intended locale and detail. |
| Pending reply and retry | Hold the write receipt while the composer is active. A confirmed reply appears once. An unconfirmed write focuses the visible Retry control and a deliberate retry reuses the original request ID and body. Lock or a viewer change prevents the held receipt from restoring the draft or moving focus back into the old detail. |

Compare the three proposed directions using the same roles and threads. Apply
the direction-specific checks to the layout the owner selects.

| Direction | Fit and acceptance |
| --- | --- |
| Split inbox | A list alongside the thread is useful for switching authorized Staff work. Test at the pane-width breakpoint, including the current Staff Case 42.5rem container breakpoint. At narrow widths, Back returns to the authorized list with its prior position and a sensible focus target. Test direct-entry Back too. A detail with no authorized in-view list uses its existing Back destination. On narrow detail entry, the inactive list stays out of the tab order and no list request starts. [Cosmo reference](https://dribbble.com/shots/26783582-Cosmo-Customer-Support-Dashboard-Unified-Inbox) |
| Focus thread | Full width favors client Case and narrow screens. Open the details on demand and close them without disturbing the history position, draft or composer. Closing restores focus to the details trigger. Verify the existing localized Back destination. [Messenger reference](https://dribbble.com/shots/21973696-Messenger-Mobile-and-Desktop-App-UI-Kit) |
| Context beside chat | A side panel helps where authorized facts and actions support the current task. Collapse it as space narrows and omit it when there are no useful details. Check that collapsed controls leave the tab order and that the panel exposes only permitted facts and actions. The thread and composer remain usable during both transitions. [Trengo reference](https://dribbble.com/shots/23396106-Trengo-Integration-Sidebar) |

Capture sanitized document and history offsets, element bounds, focused target,
visibility state and request ordering. Keep physical keyboard results separate
from emulation and synthetic session evidence separate from live acceptance.
Keep the fixture operator loopback-only. Device checks remain pending until an
approved device-accessible synthetic setup is available.

#### Access-layout QA evidence — November 13, 2026

The four-view plan landed on local `main` in `cee665b`. The exact temporary
staging patch was reproducible from that commit and is gone. The cleanup kept
all 42 tracked browser files and two error-suite files and preserved the
linked device and release evidence. QA owns no separate test file.

The Mac's shared-memory limit stopped the disposable Case host at `initdb`.
A network-disabled local Linux preflight started PostgreSQL 18.6 and verified
the fixture owner role, database, private Unix socket and exact data directory.
The disposable cluster and container were removed. The existing cache has
separate PostgreSQL and Node images. The full host still needs Linux-native
workspace dependencies and Chromium in the same disposable environment.
The serial four-view run and physical phone keyboard checks are pending.

##### Accepted rollout `5f17bf3` — November 13, 2026

The owner reported acceptance of `release-20261113t15171794583049z-2301`
for source pin `5f17bf3c3c680bc7576d297c6b6c6f04dd9c85eb`. The deployed
in-app browser showed the signed-in English Dashboard masthead, Dashboard
and Account links, and Lock now at 391×987. Public HTTPS returned 200 for
Home and Help in both locales. Credential-free protected page requests
returned initial shells, and the Account profile and Account and Staff
session-status endpoints returned empty 404 responses.

On the exact pin, the existing Account `browser-access-layout` section
passed all eight cases and `browser-intake-recovery` passed both cases in
isolated Chromium. Access layout covered desktop and mobile admission,
concealment on tab return, denial and retry, and the synthetic conversation
slot in desktop English light mode and mobile Swahili dark mode. The slot
kept one history scroller and a reachable composer at the simulated phone
viewport. Intake recovery reopened the saved case for the same viewer and
returned a changed viewer to Dashboard with the old case concealed. The
runner recorded zero external requests or browser errors. All 161 input
hashes in each run matched the source pin.

The signed-in observation covered the Dashboard shell. The four actual
conversation views, a physical phone keyboard and inbox delivery remain
pending in this combined record. The disposable Account copy and its
generated receipts were removed after these results were recorded.

### Shared notifications

The locale layout mounts one shadcn Sonner host through the shared
`useToast` API. Sonner owns the notice, announcement, and swipe. The shared
countdown pauses until both pointer hover and keyboard focus have ended.

Use the installed workspace dependencies to check the Toast queue and routed
sign-in notice. From the repository root, run the offline checks with
`pnpm --filter @jambo-finance/web exec node --test tests/browser/toast.test.mjs tests/authentication/authentication-client.test.mjs`.
The rendered check needs local Chrome and starts an isolated loopback Next.js
host with synthetic responses.

```sh
pnpm test authentication-client browser --toast-only
```

From the repository root, `pnpm test authentication-client dialog-review`
starts the synthetic dialog preview on loopback.

The browser check expects a six-second default, independent hover and keyboard
focus pauses, the remaining duration after both end, and a fresh timer for the
next notice. It also checks keyboard access, dismissal and an optional action.

## Case API and list checks

The `Route entries` subsection of `pnpm test cases http` exercises the saved
entries, Auth ingress validator, dispatcher and handlers across local, ngrok and
deployed profiles with identity, eligibility and database doubles. The same file's
`List` section checks bounded JSON, internal scopes and safe failures. The
client and controller sections check projected requests, DTOs, cancellation,
account switches, reentrant callbacks and bounded page replacement. These checks
use synthetic data and explicit service doubles.

The synthetic preview mounts the actual responsive `CaseConversationInbox`, list,
team dialog, picker and founder removal controls. Its founder list deliberately
pages the selected case off-page; the conversation must fresh-read and remain
available only when its own read permits it. DOM review counters expose list/read
calls and saved replies, including exact retry after a lost response. They are
fixture evidence, not production telemetry or backend authorization.

The `Inbox` section in `staff.test.mjs` executes the saved
component using controlled hooks to check restoration dependencies, render guards,
current-store navigation and lifecycle cleanup. It is not a real React scheduler or browser test. Rendered
checks use the maintained preview, while the separate real-route PostgreSQL suites
check actual permissions, transactions and revocation. Shared Staff composition
uses the same module with current admission/viewer/epoch; its shell remains owned
by Staff Workspace.

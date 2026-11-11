# Connected authentication and tax filing case test

This harness connects the saved native Auth forms to Better Auth, the current
session policy and real tax filing case services. The recommended mode creates an
owned disposable PostgreSQL cluster. Four synthetic accounts use normal browser
signup/sign-in; the account dropdown supplies test inputs/request tracking and
never selects a login cookie. No email is sent to SES or Lark.

## Start the current disposable flow

From `apps/web`, with the existing dependencies and PostgreSQL test binaries:

```sh
pnpm exec node tests/browser/connected-auth-case.mjs --disposable
```

This is an explicit synthetic test write, not an existing-database migration. The
factory creates a socket-only private cluster and separate migration, runtime and
founder-operator roles. It applies the actual registered migration chain (currently
`0000`–`0010`), checks current Drizzle schema/snapshot consistency and exposes the
current twenty-one public tables through an opaque in-process handle. Current
session-policy consumers require the narrow Workspace membership SELECT right;
that read grants no Workspace admission or membership writes. The imported runtime
checks the actual connection identity; a caller cannot replace the handle with
JSON, an arbitrary URL or a Neon endpoint. It uses no owner-local environment file
or pinned `0007` receipt and does not change that existing database.

Open the printed **`http://localhost:<port>`** URL and retain that exact origin.
Changing to `127.0.0.1` changes browser origin/cookie context. The launcher prints
only the path of its private software-authenticator inputs. The temporary
`browser-inputs.json` is mode `0600` inside a private directory; it contains the
generated test password and captured TOTP URIs. Do not copy its values into reports,
screenshots or commits.

## Restricted Neon development browser flow

After reviewing the pinned development plan, stopping other application writers
and confirming that only synthetic actors will be created, run:

```sh
pnpm exec node tests/browser/connected-auth-case.mjs --neon-development \
  --plan /ABSOLUTE/REPOSITORY/docs/output/neon-pg18-rehearsal-2026-11-07/proposed-neon-plan.json \
  --secrets /ABSOLUTE/REPOSITORY/.env.neon-development-roles.json
```

This explicit mode reads the fixed private app env and original application
pg/Drizzle adapter. It accepts only the reviewed development endpoint, database,
restricted runtime role, password and strict TLS mode. A matching schema/history/
role/ACL preflight, empty fifteen-table baseline and exclusive advisory lease
precede any test writes. Production routes, app env and migrations are unchanged.

Four planned invalid-domain actors complete saved browser signup/sign-in, native
TOTP and exact recovery acknowledgement. The account selector supplies test inputs
and limiter bookkeeping; the real browser cookie selects identity. Founder roles
are provisioned only for those exact synthetic identities through the restricted
operator after all four accounts are ready. There is no real founder promotion.

Signup now captures the real typed code email. The private `browser-inputs.json`
contains its current synthetic code per exact planned recipient; use that code
in the actual verification form to test entry/paste. The fixture verification
button can instead submit the captured code to the same native endpoint for
setup convenience; that shortcut does not test the code input itself. Verification
must acknowledge `status:true` and `token:null`, then normal sign-in follows.
Codes stay out of URLs, props and logs. The fixture submits the code in the native
verification request body. The application exercises legacy links in the separate
Auth route and email rendering suites.

All mail is captured in this child process; this is not mailbox/SES/Lark delivery
acceptance. The normal app's configured sender remains separately gated by current
SES identity/recipient access, monitored feedback and suppression readiness. An
expired AWS session is not evidence that those gates passed. Never send live mail
by testing normal signup while those checks are unverified.

The saved workspace/controller is staff-only. The small `ClientConversationFixture`
is a **test-only client adapter**, not the completed product portal. Its bounded
same-origin dispatcher calls the existing read/client-reply services with current
membership revision; staff/manager snapshots are denied and internal roster fields
are projected out. It reuses workspace labels, conceals on hidden views and binds
uncertain retry to the same principal, body, key and membership revision. Production
client UI, uploads and mail workers remain separate implementation work.

The private lifecycle drains admitted operations/native tasks and ends the original
pool before exact ID-scoped cleanup. It rediscovers ambiguous synthetic signup/case
receipts only by the recorded exact emails/creation UUID, checks both directions
of foreign references and rejects any unowned row. Final fifteen-table emptiness
and an unchanged full preflight precede lease/direct connection release. A cleanup
failure retains the private manifest for review; no wildcard deletion or TRUNCATE
is used. The child restores its process env and removes private inputs/temp app.
Keep other writers stopped until this completes. Normal local startup belongs to
Auth after explicit cleanup release; do not silently restart it during the test.

## Existing owner-local mode is held

The default command and `--preview` still perform the separate read-only metadata
preview for the existing `127.0.0.1:5433/jambo_finance_development` target. That
[local helper](../../scripts/prepare-local-tax-filing-cases.md) deliberately pins
the earlier `0000`–`0007` history, fourteen-table schema and reviewed ACL receipt.
Such a preview is not proof that current session-policy code can run there.

Do not use `--apply` for the current flow against that owner database. Its historical validator pins `0007`; this guide makes no fresh claim about the
retained local database version. A reviewed current migration/runtime-role
receipt is required before using that mode. This milestone does not apply that migration
or weaken the existing target checks. Use `--disposable` for current connected
tests. That older local mode creates no Neon project or real founders. The separate
explicit Neon mode above uses the existing reviewed development project.

## Browser walkthrough

1. Select each planned account: first founder, second founder, client and staff.
   Their unique addresses end in `@example.invalid`. Use the displayed name/email
   and private test password in the actual signup form.
2. Enter the captured code from the private test-input file into the real form,
   then explicitly sign in. The optional fixture verification button submits the
   same native code without testing input interaction. Mail remains in memory;
   no real recipient or provider is contacted.
3. Complete native TOTP enrollment, verify a current code, display recovery codes
   and explicitly acknowledge that exact batch. Skip optional passkey enrollment
   for this bounded browser run. Completion adopts the real verified session.
   Native logout/sign-in, rather than the account dropdown, changes identity.
4. After all four accounts finish, sign in as the first founder again. The fixture
   prepares only the controlled synthetic founder pair and support-only staff
   approval. The client's own live session creates one tax filing case. Email or
   Lark membership never supplies a role.
5. Use the founder picker to assign ordinary staff primary support. Sign out and
   sign in as that staff member, recheck current access and send a reply. The
   current case grant and native session are checked on the actual transaction.
6. Exercise the staff session controls: warning/Keep working, idle expiry and full
   native sign-in to resume. Lock now conceals immediately while the server locks
   the group. The fixture can withhold one lock response to test honest uncertainty
   and retry/reconciliation. A newly verified sign-in group can resume while the
   old group remains locked. Test the absolute deadline and a second browser tab.

The disposable fixture's deadline controls age only the current owned synthetic
sign-in-policy row using fixed server-side transitions. Browser timestamps, group
IDs, factor flags and arbitrary SQL are not accepted as test authority. The
withheld-response control does not imply that the server lock failed.

## Session and case boundaries

The retained `recheckTaxFilingCaseSessionAccess` name now delegates to Auth's
`recheckSessionAccess` on the caller's transaction connection. TOTP proof binds the
current authenticator generation; passkey proof identifies the exact current owned
credential and holds its share lock. Verified setup and acknowledgement of the
current recovery batch are also required. Password-only, stale-factor and
recovery-code sessions do not enter protected case work. Active-authenticator
recovery/replacement is not implemented by these controls.

The server chooses current founder/Admin, ordinary Staff or client timing from
controlled application eligibility and provenance, independently of case authority.
Founder/Admin idle is thirty minutes; ordinary Staff is five and clients fifteen.
Each warns in the final minute; absolute lifetime is eight hours. Read-only status,
polling and autosave do not renew activity. The shared Staff panel accepts the
server-selected `admin` and `staff` timing profiles; own-account consumers also
accept `client`. A timing profile never grants resource access. The separate
`auth-session-browser.mjs` synthetic HTTP composition checks the new concealed
Admin modal and ordinary timeout redirects; it is not a native Auth/DB ceremony.
Full maintained sign-in is the unlock path. Founder-original-export freshness is
a separate Auth action requiring verification within five minutes, alongside the
still-independent export/custody/version/permission consumer.

Case context rechecks current session/resource policy after relevant lock waits
and before writes/return. The workspace facade snapshots the server callback;
creation, client reply, revocation and inbox listing also accept it. For inbox
calls use the third argument, for example
`listTaxFilingCases(headers, {scope: 'staff'}, policy)`. Current eligibility, case
participation, exact grants, preparation, document custody and signing authority
remain separate. A saved reply proves persistence, not email delivery.

## Private host and cleanup

The temporary Next host reuses saved components and adapters without opening a
production route. Its loopback bridge validates Host/Origin, methods, bounded
bodies and a server-only capability. The Next child receives no database password
or Auth secret. Only planned invalid-domain recipients reach the captured email
transport. Current backend source hashes are checked so concurrent source changes
cannot silently become the tested evidence.

The disposable mode owns its entire cluster, including native verification rows;
it can allow the maintained passkey authentication paths without broadening the
older owner-local cleanup scope. No physical-passkey acceptance is claimed here.

Stop with Ctrl-C or terminate the printed launcher PID. Shutdown stops admission
and drains active handlers before closing the native runtime. It then closes the
opaque owned database handle, stops/removes that private cluster and checks closure.
All its roles/grants disappear with that cluster; the existing owner database's
grants remain untouched. Temporary apps and private inputs are removed. Safe
diagnostic counts and cleanup status are recorded under `.local/connected-auth-case-*`.
If draining or cleanup fails, inspect that private scope; never redirect cleanup
to another database or reconstruct an opaque handle from a JSON manifest.

## Code map

| File | Responsibility |
| --- | --- |
| [connected-auth-case.mjs](connected-auth-case.mjs) | Explicit mode, native dispatch, captured verification, controlled preparation and drained shutdown. |
| [disposable-case-database.mjs](disposable-case-database.mjs) | Owned socket cluster, current schema/history, restricted roles, opaque handle and closure checks. |
| [disposable-browser-flow.mjs](disposable-browser-flow.mjs) | Planned synthetic identity adoption, founder/staff preparation and fixed deadline test transitions. |
| [connected-auth-case-fixture.tsx](connected-auth-case-fixture.tsx) | Saved Auth/workspace/staff-session composition and developer controls. |
| [local-auth-runtime.mjs](local-auth-runtime.mjs) | Saved backend compilation, captured mail, actual runtime identity and source checks. |
| [workspace-host.mjs](workspace-host.mjs), [local-http.mjs](local-http.mjs) | Temporary Next app, guarded proxy and bounded request reader. |
| [session-access.ts](../../src/server/authentication/session-access.ts) | Auth's current-generation, exact-credential, idle/absolute and action-freshness policy. |
| [session-access.ts](../../src/server/tax-filing-cases/session-access.ts) | Application profile selection and caller-transaction Auth delegation. |

## Current browser evidence — November 7, 2026

The disposable run passed four native account setups, controlled founder
provisioning, primary staff assignment and a staff reply. It also passed warning/
Keep working, idle expiry followed by new native sign-in, lost-lock-response
concealment followed by confirmed lock, the eight-hour limit and two-tab
concealment/revalidation. The viewport was 1280px desktop. The attempted narrow
override did not take effect, so this run establishes no 320px result.

The [current handoff](../../../../docs/architecture/DEVELOPMENT_HANDOFF.md#04-current-learning-checkpoint)
owns exact receipts, screenshots, source identities and remaining gates. The
[earlier native-Auth checkpoint](../../../../docs/output/connected-auth-case-flow-2026-11-07/checkpoint.md)
is historical evidence for the preceding `0007` integration, not proof of the new
session-policy schema. Neither documentation path is a runtime dependency.

Public Auth/case routes remain closed. Physical-device passkeys, native-language
and full accessibility acceptance, live mail, tax documents, Form 8879 signing,
whole-host RAM and real founder/Neon onboarding are not established by this run.

## November 8 Neon browser acceptance

The explicit Neon pass completed four saved-browser signup/MFA/recovery flows,
four HTML/plain-text verification captures and native302 returns, a client-owned
case/message, founder assignment with full staff names/roles, an assigned-staff
reply and exact retry after a withheld committed response. A fresh client MFA
session saw both messages once. The client UI was the test-only adapter above.
Cleanup returned all15 app tables to empty with full preflight unchanged; all97
tracked final source hashes and both env files matched. No live email or real
founder access was granted. Auth restored normal local Next and nine anonymous
HTTP checks passed; production admission stayed closed. Exact evidence and the
remaining live-mail/navigation observations belong to the
[current checkpoint](../../../../docs/output/neon-browser-flow-2026-11-08/checkpoint.md).

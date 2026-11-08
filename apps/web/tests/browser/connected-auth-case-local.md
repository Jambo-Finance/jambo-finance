# Connected local authentication and tax filing case test

This harness connects the real browser signup/signin and onboarding components to
the existing local PostgreSQL database and tax filing case services. It creates
four synthetic accounts through their normal forms. The account dropdown supplies
test inputs and request tracking; it never signs someone in or selects a cookie.
The older seeded `tax-filing-case-local.mjs` runner remains a separate test.

## Start

From `apps/web`, inspect the target first:

```sh
pnpm exec node tests/browser/connected-auth-case-local.mjs
```

The default, also available as `--preview`, uses a database-enforced read-only
transaction and prints safe target/schema metadata. It starts no browser host and
creates no accounts. To run the connected test explicitly:

```sh
pnpm exec node tests/browser/connected-auth-case-local.mjs --apply
```

The [local preparation helper](../../scripts/prepare-local-tax-filing-cases.md)
requires the existing private `.env.development.local`, the exact
`127.0.0.1:5433/jambo_finance_development` target, restricted `jambo_web_local`
runtime role, reviewed migration history `0000`–`0007`, pinned schema/ACL evidence
and fourteen empty application tables. Apply prepares only the reviewed case
runtime grants; it does not apply migrations or change Auth grants. Any mismatch
fails closed. Do not substitute a Neon or other database URL.

Open the printed **`http://localhost:<port>`** URL. Keep that exact origin throughout
the run; switching to `127.0.0.1` changes the browser origin and cookie context.
The launcher prints the private software-authenticator input file's path, never
its values. That temporary `browser-inputs.json` is mode `0600` inside a private
temporary directory; it contains the generated test password and captured TOTP
URIs. Treat it as credentials and do not copy it into reports or commits.

## Browser walkthrough

1. Select each planned account in turn: first founder, second founder, client and
   staff. Their unique addresses end in `@example.invalid`. Fill the actual signup
   form using the displayed address/name and private test password.
2. Use the fixture's email-verification button, then sign in through the actual
   form. The saved Auth email callback runs against an in-memory capture transport;
   no message reaches SES or Lark. The host validates and consumes the captured
   verification JWT internally; the token never enters browser props, URLs or logs.
3. Complete native TOTP enrollment with the private software-authenticator URI,
   verify a current code, display recovery codes and explicitly acknowledge the
   exact current batch. Skip optional passkey enrollment for this bounded test.
   Completion adopts the real verified session; the readiness button can recheck
   it. Native logout/signin, rather than the account dropdown, changes the user.
4. Repeat for all four accounts. Client adoption creates one synthetic tax filing
   case while that client's real session is live. Sign in as the first founder
   again, recheck readiness and use the fixture's support-role preparation action.
   It invokes controlled founder provisioning and local staff approval; no email
   address alone grants authority.
5. In the real workspace, exercise founder replies and primary staff assignment.
   Sign out and sign in as the assigned staff member, recheck readiness and reply.
   Arm the lost-response control before a reply to test retrying the same saved
   message once. Reload, recheck readiness and confirm retained history. Finally
   use native logout and confirm the protected workspace disappears.

## Boundaries and cleanup

The case policy rechecks current session, stored authenticator version, verified
TOTP setup, acknowledged recovery batch and permitted native factor evidence on
the caller's transaction connection. Case membership, staff eligibility and exact
support grants remain separate checks. This is bounded local setup assurance:
production idle/unlock, recovery, factor-generation, document/export and signing
gates remain independent. A saved reply here proves persistence, not email delivery.

The temporary Next host reuses saved components and adapters without adding a
production route. Its private loopback bridge validates Host/Origin, methods,
bounded bodies and a server-only capability. Anonymous passkey authentication is
excluded because this fixture cannot claim ownership of those challenges. The
Next child receives no database credentials or Auth secret.

Stop with Ctrl-C or terminate the printed launcher PID. Shutdown stops new bridge
requests and drains active handlers before closing the native runtime and deleting
only run-owned accounts, case rows, observed verification records and tracked rate
keys. Runtime grants remain prepared. Private IDs-only `fixture.json` and safe
`cleanup.json` receipts live under `.local/connected-auth-case-*`. If draining or
cleanup fails, inspect the retained private scope; do not truncate tables or
reconstruct cleanup authority from a JSON manifest. Temporary credential inputs
are removed during successful runtime shutdown.

## Code map

| File | Responsibility |
| --- | --- |
| [connected-auth-case-local.mjs](connected-auth-case-local.mjs) | Target preview/apply, run ownership, native dispatch, adoption, controlled provisioning and shutdown. |
| [connected-auth-case-fixture.tsx](connected-auth-case-fixture.tsx) | Test controls around the actual onboarding and workspace components. |
| [local-auth-runtime.mjs](local-auth-runtime.mjs) | Restricted database identity check, saved backend compilation, captured mail and private runtime. |
| [workspace-host.mjs](workspace-host.mjs), [local-http.mjs](local-http.mjs) | Temporary Next host, guarded proxy and bounded request reader. |
| [prepare-local-tax-filing-cases.mjs](../../scripts/prepare-local-tax-filing-cases.mjs) | Pinned local preparation, opaque browser-run capability, session adoption and exact cleanup. |
| [workspace-http.ts](../../src/server-adapters/tax-filing-cases/workspace-http.ts), [casepolicy.ts](../../src/server-adapters/tax-filing-cases/casepolicy.ts) | Real case dispatch and transaction-bound setup checks. |

## Recorded local browser result — November 7, 2026

The owner-local [checkpoint](../../../../docs/output/connected-auth-case-flow-2026-11-07/checkpoint.md)
and [review receipt](../../../../docs/output/connected-auth-case-flow-2026-11-07/review.json)
retain this run's evidence; these excluded documentation files are not runtime
dependencies or portable test prerequisites.

The observed connected run completed all four signup → captured verification →
signin → TOTP → recovery-code display → exact acknowledgement → optional-passkey
skip → session adoption flows. Founder primary assignment to staff and a staff
reply worked. With one successful reply response withheld, retry saved the message
once; full reload showed two messages. Ordinary staff had no founder picker, and
native logout hid the workspace. A wrong TOTP produced a translated error before a
valid retry succeeded. One Swahili 320px sample had `scrollWidth` of 320px.

A separate one-account run reloaded after TOTP but before recovery acknowledgement.
Code actions, acknowledgement and Continue stayed disabled until explicit password-
confirmed regeneration displayed a new batch. Acknowledging that batch completed
setup. Partial cleanup removed the one account and its two session references;
no case or support role was created. The timezone warning from the first run was
absent after Auth aligned its standalone provider with the project's UTC setting.

These are local browser observations, not production-route, Neon, provider-mail,
tax-document or Form 8879 acceptance. Physical passkeys were not tested. The narrow
viewport observation does not establish all-device accessibility, visual or
native-language approval.

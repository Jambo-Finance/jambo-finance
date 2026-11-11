# Staff Workspace

The selected Summary strip uses `/[locale]/staff`, desktop top navigation, a
full-height docked tablet sidebar and a full-height mobile navigation drawer.
Admin and Staff share one frame. Current navigation exposes implemented routes;
new modules join this layout rather than create another dashboard or Auth flow.

## How the source connects

- The staff route layout supplies the configured origin, locale, owned catalogs,
  provider and frame; nested pages supply content.
- `controller.ts` owns current admission and both released case controllers.
  Session concealment aborts pending reads and clears visible identity/module
  data synchronously. Restore reads current server session policy, then workspace
  membership/capabilities, then module data. A response from another native
  account conceals the shell. Browser state grants no authority.
- `frame.tsx` reuses branding, Outfit, locale/theme controls and native session
  UI. Confirmed Admin expiry opens the shared native sign-in modal while private
  content stays unmounted. Resume requires the same account, a new native session
  and sign-in group, and fresh admission matching the current session policy.
  A changed account exits the retained work context. Ordinary Staff/client expiry
  uses the shared sign-in redirect; manual lock and network uncertainty remain
  distinct.
- `overview.tsx` uses actual member/invitation aggregates. “Conversations shown”
  is the bounded current list count, not a firm-wide or lifetime total.
- `administration.tsx`, `data.ts` and `mutation-dialog.tsx` compose the directory,
  invitations and target-consented removal. Mutations use current revisions;
  uncertain results retain the exact body/request ID for retry. Refresh closes
  the action and reloads records. Concealment unmounts private pages.
- `account.tsx` reads the safe own-account profile and matches its viewer and
  sign-in policy before displaying read-only name/email and native security
  status. It reuses the shared profile/security sections, password-reset action
  and `/account` link; it does not edit names, email or workspace permissions.
- `conversations.tsx` mounts the released case list/thread/team/picker. Case
  participation never assigns preparation, tax documents or general helpdesk.
- `invitation.tsx` uses native registration, verification, MFA, passkeys and
  recovery. Its server page validates one token and keys the host by origin,
  locale, token and native verification error. Verification returns to a fixed
  same-origin invitation URL. Explicit Finish accepts the recipient-bound invite;
  locked/recovery-restricted sessions get a fresh-sign-in action. Setup completion
  alone grants no access. Success replaces the URL with `/staff`. Tokens are not
  written to browser storage; application storage retains only their hash.
- `http-client.ts` uses bounded same-origin, no-store JSON with a15-second
  deadline. API entries validate configured transport before private imports.
  Backend membership/action checks authorize every operation; link visibility
  never replaces those checks.

Current founders/Workspace Admins warn after29 minutes and lock after30; ordinary
Staff warns after4 and locks after5, and clients warn after14 and lock after15.
The eight-hour absolute lifetime and separate five-minute sensitive-action
freshness checks remain independent of those idle windows. Timing selects no
workspace, case, document, reviewer or signing authority.

## Routes and module integration

```
/[locale]/staff
  /account
  /work/conversations
  /work/conversations/[caseId]
  /administration/members
  /administration/invitations
  /administration/removal-requests
/[locale]/staff-invitation?token=…
/api/staff-workspace
/api/staff-workspace/session/{status,activity,lock}
```

Register permitted links in the shared navigation and add content routes beneath
`(staff)/staff`. Use the current admission generation to cancel/discard stale
reads. Each module must check its own current server capability, record scope and
assignment, and integrate workspace revocation with its eligibility before it is
mounted. Reuse native session/identity guards; support flags are not Admin roles.

`server/staff-workspace/README.md` describes the registered additive0009 migration,
48-hour invitations, removal transactions, narrow runtime rights and
preview-default Admin bootstrap. The owner selected founder1-only development
activation through the explicit v2 single-initial manifest; the original v1 pair
contract is retained. The earlier owner-led0009/runtime-grant steps were followed
by Auth-owned development activation of the dedicated SQL operator and founder1's
Admin membership/conversation management. The same Auth identity, credentials
and existing client records were retained. The registered schema history now has
eleven entries through0010 for the separately owned basic intake. See
`docs/output/client-account-c1-2026-11-09/development-activation.json` for that
dated result. It grants no founder2, reviewer or signing authority and is not
deployment/device acceptance. This source checkpoint performs no migration,
grant, account or provider action; startup and email labels never assign roles.

General technical/account tickets, preparation/reviewer assignment, filing-status
updates and client tracking, own completed-return history/contracts, name/email
editing, communications and dedicated Admin reset controls remain separately
owned work. My account already displays the read-only profile/security settings,
links to the native password-reset form and opens `/account` under that account's
independent access checks. Future modules have no placeholder functional route
or invented count here.

## Verification

Use the workspace's pinned Node directly. Focused checks are
`tests/browser/staff.test.mjs` (select `Staff workspace` by name),
`tests/browser/staff-workspace-routes.test.mjs`,
and `tests/database/staff-workspace-services.test.mjs`. The database guide lists
the service, provisioning, and runtime profile section names.
From the repository root, `pnpm --filter @jambo-finance/web typecheck` checks
the routes, UI and server types with the rest of the web app.

Disposable native-cookie PostgreSQL checks are separate from source UI renders
with explicitly synthetic HTTP DTOs. Neither establishes real mail/device or
deployed acceptance. The execution board and dated local receipt own actual
results and unapplied rollout dependencies. Runtime imports no local docs pack.

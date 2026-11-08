# Tax filing workspace browser review

For real signup, explicit sign-in, authenticator setup and the connected case
workflow, use the newer [native Auth/case guide](connected-auth-case-local.md).
It reuses the same saved product components and local database, with no
cookie-selection login shortcut. The modes below remain useful isolated reviews.

From `apps/web`, using the installed packages:

```sh
pnpm exec node tests/browser/tax-filing-workspace-preview.mjs
```

An optional `--port NUMBER` chooses an explicit port. Without it the launcher
chooses an available loopback port and prints the review URL and launcher PID.
The host binds only to `127.0.0.1`. Stop with Ctrl-C (or send TERM to the printed
launcher PID); the owned temporary app is removed after its server exits.

The launcher creates a disposable Next.js app outside the repository, symlinks
the existing web-workspace dependencies, and imports the real React feature
components through the synthetic fixture. It copies the existing Outfit font and
PostCSS configuration into that temporary app and imports current theme styles.
Tailwind's supported `@source` declarations make the actual component utilities
available in the isolated review. No installation, application route, Server
Action, Auth handler, repository configuration or database change is performed.
An explicit `@/` alias in the temporary webpack configuration resolves the real
source imported from outside that disposable app; it does not alter production
module resolution or the repository's Next configuration.
That temporary configuration also disables Next's development indicator so it
cannot cover product controls during browser review. Review-only labels and
selects stay bounded at narrow widths; neither choice changes product styling.

The child process receives a small environment allowlist, not application/AWS/Auth
credentials or database URLs. All operations are in-memory synthetic interactions;
success here does not establish server authorization, email delivery, document
safety, deployed browser policy or production readiness. The product components
are reusable; this fixture is neither a live support route nor a second Auth flow.

Review controls sit outside the product UI and select synthetic actor/access,
locale and theme states. Keep draft Swahili review distinct from layout checks.
No screenshot or test result should be described as visual approval or proof of
real taxpayer access. The current design/canvas review boundary remains intact.

## Local PostgreSQL integration

This is the connected browser milestone against the existing
`jambo_finance_development` database at127.0.0.1:5433, not the in-memory preview.
It requires the Auth0007 code committed in `cb043e3` and the pinned owner-local
cutover receipt. The code prerequisite is now available from Git; this particular
local runner still requires the separately supplied private environment and
reviewed local receipt. It is not imported by runtime/CI. Keep its strict checks
rather than weakening them to use an older migration chain.
From `apps/web` with existing packages:

```sh
pnpm exec node tests/browser/tax-filing-case-local.mjs
pnpm exec node tests/browser/tax-filing-case-local.mjs --apply
```

The default performs a read-only permission preview and exits. `--apply` is an
explicit local write: it prepares reviewed case runtime permissions, creates four
unique synthetic accounts through native Better Auth, captures verification email
locally, provisions two support founders and approves one support-only staff
fixture with an audit. It then creates the client's tax filing case through the
real case service and prints the loopback review URL. The operator tool's
[walkthrough](../../scripts/prepare-local-tax-filing-cases.md) explains its target,
schema/history and least-privilege checks. No package or migration is installed.

Select a founder and open the workspace. Assign the ordinary development staff
member through the founder picker. Switch to that staff account and send a reply.
Refresh the page and reopen the workspace: conversation history comes from
PostgreSQL. The retry control withholds one successful reply receipt so the
original request can be retried and checked for exactly one saved message.
Native sign-out revokes the selected session; refreshing then denies access.
The client fixture must never display the internal staff panel.

Account-selection and failure controls are developer-fixture operations, confined
to the temporary loopback host. Real case authority comes from native session
cookies and server services. Exact Host/Origin, private no-store responses, bounded
bodies and a private server-to-server capability protect the temporary connection.
The Next child receives neither DB credentials nor the Auth secret. No production
case/Auth route or real taxpayer account is created; the public Auth/idle/MFA
release gates are unchanged. The same reusable adapter/transport can be mounted
after those gates without rebuilding the case services or React UI.

Stop with Ctrl-C or TERM to the launcher PID. Cleanup removes only exact owned
synthetic case/account records and the temporary app/runtime. A private IDs-only
manifest under `.local/tax-filing-case-browser-*` supports investigation if the
process is interrupted abnormally; it contains no passwords, cookies or tokens.
The reviewed runtime database grants remain installed. Do not use broad TRUNCATE
or reuse this fixture to provision real founders.

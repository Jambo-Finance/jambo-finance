# Tax filing workspace browser review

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

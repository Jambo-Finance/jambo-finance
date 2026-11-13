# Portable application mail

This package owns the Guiding thread shell and types, the shared ZeptoMail HTTPS
sender, General Support code and link templates, durable delivery metadata and
the transactional queue producer. The web app uses the sender for direct Auth
and Staff invitation mail. The worker sends queued Case and General Support mail.

Release `7bed92c` keeps the configured From. General Support receipts, staff
reply notices and resolutions route human replies to `support@jambofinance.com`
in Lark. Case notices and Staff invitations use the configured Lark Reply-To
when set. Auth messages and signed-out support proof codes omit Reply-To.
[Worker settings](../../apps/worker/README.md) ·
[Release and owner acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-owner-acceptance.md).

`createDeliveryQueue({deliveryKey})` exposes `enqueueProofCode(db,input)` and
`enqueueSupportNotice(db,input)`. `db` is **the domain transaction's**
`fromDrizzle(tx,sql)` adapter, re-exported by `queue`. Producers use pg-boss's
documented direct job INSERT path, pinned to pg-boss12.38.1/schema46. They never
start a pg-boss instance/cache or acquire another connection inside that protected
transaction. Queue/schema construction is a separate reviewed migrator action;
`migrations` only renders the library's construction/upgrade/rollback plans.

All web instances sharing this development queue—local, configured ngrok and
main website—and the worker use the same configured `PUBLIC_APP_ORIGIN` for
outbound portal links. Each web instance keeps its own `BETTER_AUTH_URL` for
request transport, cookies and origin checks. A request cannot choose the mail
origin; a worker skips a delivery whose saved origin differs from its configured
one. This is a configuration contract, not evidence that real settings were changed.

Every job contains only `{deliveryId}`. The metadata row stores ticket/event or
challenge correlation, verified contact snapshot, locale and configured origin;
it stores no ticket subject, message body, code verifier or Auth token. Proof codes
are six digits encrypted with AES-256-GCM under `MAIL_DELIVERY_KEY` (canonical
base64,32 bytes), separate from `GENERAL_SUPPORT_PROOF_KEY`. AAD binds delivery,
challenge, ticket, guest, generation, contact and expiry. `v1` is the envelope/key
format, not an automatic rotation system. Keep the current key available through
all pending short-lived challenges; rotate with an explicitly reviewed drain or
invalidation/resend plan. Never substitute the Auth secret or log key material.

Proof issuance atomically schedules its ordinary delivery and a distinct delayed
ID-only expiry job. Accepted/skipped attempts and successful code redemption purge
ciphertext immediately. The retained purge reason distinguishes accepted,
skipped, expired and consumed payloads without changing the delivery outcome. The
expiry job clears expired ciphertext before even terminal-state handling, without
overwriting live attempt tokens/outcomes. Worker outage delays physical cleanup
until recovery; expired proof never grants access. Failed proof delivery is not
replayed: a user requests a new generation. This does not erase ticket history,
database backups or operational recovery copies.

Customer notification kinds selected for G1c are requester-only `received`, `staff-reply`
and `resolved`. Generic email contains no ticket text or access credential; its
ticket link still requires current account/proof access. Staff queue notices and
email reply import have separate scope and acceptance.
Current signed-in recipient must still exist with verified email matching the
captured contact; a change skips delivery rather than redirecting it. Guest
notices require retained proof for that exact ticket/contact, never email-based
account matching.

The deployed worker records ZeptoMail submission acceptance as
`zeptomail:<request_id>`. The Agent log can correlate an uncertain attempt using
the opaque delivery UUID in `client_reference`. The worker holds uncertain sends
for review and retries known pre-submission failures within the existing bounds.
A saved acceptance prevents another send after pg-boss acknowledgement loss.
Record provider acceptance, inbox receipt, Lark reply and feedback separately.
[Uncertain delivery review](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#uncertain-delivery-review).

## Authoring and checks

Read for this batch: installed Jambo language skill, workflow, rubric, glossary
and reference pack; current AGENTS/architecture/execution board and proof seam;
Taste PROJECT and GPT variant; current canvas checkpoint and existing shell.
Concrete application: task-specific EN/SW copy, escaped real text, existing
Outfit/palette/hierarchy and email-safe table layout. No layout redesign, canvas
mutation, typography/image/motion dependency, public hero/AIDA/randomization
quota or legal/tax claim is applicable to these operational emails. The source
shell is copied with only its portable import suffix changed; the web consumes
compatible re-export wrappers.

Copy brief: the code verifies one ticket's contact/access only, not an account or
taxpayer; notices describe durable ticket events and direct replies to the portal.
English and target-only Tanzanian Swahili were reviewed in those contexts by
Codex (model identity unknown). The pair preserves one-ticket scope, expiry,
optional reopen and the fact that ordinary email replies do not update history.
The resolved wording describes a recorded action, not proof that the underlying
problem disappeared. Native/qualified acceptance remains open. Vale 3.26.0 ran on
the exact extracted English text with no findings; package catalog scope is not
supported by the installed helper, so its documented whole-text mode was used.
The [source mapping](../../docs/output/general-support-foundation-2026-11-08/g1c-mail-English-source.json)
and [actual Vale result](../../docs/output/general-support-foundation-2026-11-08/g1c-vale-mail-text.json)
record that limit. No glossary, native-language or legal approval follows.

The recorded local checkpoint passes [five mail tests](../../docs/output/general-support-foundation-2026-11-08/g1c-mail-pure.log)
and [12 worker pure tests](../../docs/output/general-support-foundation-2026-11-08/g1c-worker-pure.log).
These include both locale templates and link/code invariants, not inbox-client
rendering or visual acceptance. Actual disposable PostgreSQL checks pass 17
delivery entries, 24 guest/schema/native integration entries, one supervised-worker
entry and six saved-migration entries: 48 including parent tests, plus the earlier
[seven queue compatibility checks](../../docs/output/general-support-foundation-2026-11-08/g1c-queue-compatibility.json).
See [delivery](../../docs/output/general-support-foundation-2026-11-08/g1c-delivery.log),
[guest/native](../../docs/output/general-support-foundation-2026-11-08/g1c-guest-pg.log),
[worker](../../docs/output/general-support-foundation-2026-11-08/g1c-worker-pg.log)
and [migration](../../docs/output/general-support-foundation-2026-11-08/g1c-mail-migration.log)
logs for the exact cases. Fake SES was used; [cleanup](../../docs/output/general-support-foundation-2026-11-08/g1c-database-cleanup.json)
records closed fixtures and unchanged baseline IPC IDs.

The [isolated build receipt](../../docs/output/general-support-foundation-2026-11-08/g1c-build.json)
records a passing normal Next 16.4.5 Turbopack web build and compiled mail/worker
packages without private environment input. The final origin regression and
guest browser checks pass; actual HTML email composition passes18 contexts.
See the final [G1c receipt](../../docs/output/general-support-foundation-2026-11-08/g1c-result.json)
for its counts, inspected images, source hashes and limitations. The rehearsal
used candidate migrations and grants.
These checks changed no real environment or grants, contacted no mail provider,
sent no actual mail and performed no deployment.
Live credentials, recipient/inbox acceptance, monitored feedback/suppression,
native language, screen reader and physical-device acceptance remain separate.

The current native integration log is `g1c-origin-pg.log` (eight entries), replacing
the seven native entries inside the earlier combined23-entry guest log. Counts
above do not add repeated runs. The final build log records pnpm's automatic
pinned-dependency verification/restoration inside its isolated copy; shared
installed dependencies and outputs were untouched.

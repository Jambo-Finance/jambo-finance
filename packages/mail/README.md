# Portable application mail

Maintained by the Codex chat **Email Templates & Delivery**
(`01a1bd40-8bdd-7d31-bb94-ddb81cee066f`). This guide also holds the workstream's
decisions, check results and current drafts.

This package owns the Guiding thread shell and types, the shared ZeptoMail HTTPS
sender, General Support code and link templates, durable delivery metadata and
the transactional queue producer. The web app uses the sender for direct Auth
and Staff invitation mail. The worker sends queued Case and General Support mail.

Release `7bed92c` keeps the configured From. General Support receipts, staff
reply notices and resolutions route human replies to `support@jambofinance.com`
in Lark. Case notices and Staff invitations use the configured Lark Reply-To
when set. Auth messages and signed-out support proof codes omit Reply-To.
[Worker settings](../../apps/worker/README.md) ·
[Release and owner acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance).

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

Use the shared Guiding thread layout and the EN/SW catalogs. Review copy in its
actual recipient and access context with the Jambo Finance language-review skill.
Use whole-text Vale for English Mail copy when the catalog tool cannot read the
package scope. Preserve the ticket-only proof boundary and direct the recipient
to the protected portal.

From the workspace root with the pinned dependencies installed, build Mail
before running its Node test suite. The tests read compiled output and use
synthetic records and fake provider responses.

```sh
pnpm --filter @jambo-finance/mail build
pnpm --filter @jambo-finance/mail test
```

To run one section, choose its name from the table.

```sh
pnpm --filter @jambo-finance/mail exec node --test --test-name-pattern='Queue and reviewed replay' tests/mail.test.mjs
```

| Section | Coverage |
| --- | --- |
| Payload and configuration | Proof and Case envelope isolation, bound metadata, size and origin validation |
| Queue and reviewed replay | ID-only jobs, exact retries, expiry and held-send predicates |
| ZeptoMail transport | Settings, request fields, acceptance, sanitized failures and cancellation |
| General Support rendering | EN/SW code and ticket notice destinations and content |

The November 8 General Support rehearsal used fake SES. Its
[results](../../docs/output/general-support-foundation-2026-11-08/g1c-result.json)
and [walkthrough](../../docs/output/general-support-foundation-2026-11-08/g1c-walkthrough.md)
index the build, browser, database and cleanup evidence. The
[mail copy source map](../../docs/output/general-support-foundation-2026-11-08/g1c-mail-English-source.json)
and [Vale result](../../docs/output/general-support-foundation-2026-11-08/g1c-vale-mail-text.json)
record the original language checks. Use the
[EN/SW gallery manifest](../../docs/output/react-email-templates-2026-11-11/manifest.json)
for export parity and the owner acceptance receipt above for live mail.

## Mail checkpoints

| Date | Source and evidence |
| --- | --- |
| November 11, 2026 | The [synthetic EN/SW gallery](../../docs/output/react-email-templates-2026-11-11/preview.html) covers 17 email types and 68 HTML and plain-text exports. The manifest records subjects, source hashes and runtime parity for the Case reply. |
| November 12, 2026 | The [ticket-specific internal notice](../../docs/output/general-support-queue-notice-2026-11-12/claim-link/manifest.json) was verified offline in EN/SW. Staff confirm Claim in Staff Workspace. General Support owns the producer and [integration evidence](../../docs/output/general-support-experience-2026-11-12/verification.md). |
| November 13, 2026 | `3c63328` merged the portable Mail checks into one suite. All 21 cases passed before and after the merge. Each section also passed independently with 7, 7, 6 and 1 cases. |

The [scoped Claim patch](../../docs/output/general-support-queue-notice-2026-11-12/claim-link/claim-only-d823cff.patch)
connects the ticket creation transaction and the protected Claim action in an
isolated `d823cff` checkout with the `192306f` worker and renderer. Its SHA-256
is `0861f6ca6c733636eea27d7978a871f70555c0d16f2e98c159f6f90bba4481bb`.
Mail and worker builds, Web route generation and typecheck, 100 offline
checks, 98 disposable PostgreSQL 18.6 checks and eight synthetic browser flows
passed. The EN/SW subjects, HTML and plain text match the approved exports
after adding the export file newline. Both formats open the same protected
ticket. The browser verified that opening the ticket leaves assignment intact
and that a conflicting Claim displays the current assignee. Vale 3.26 reported
zero findings on the English text. The browser used synthetic admission.
General Support received the patch for reconciliation with its language
confirmation and consolidated tests. Shared `main` still has the consumer
only. Migration order and the compatible worker rollback remain release work.

The owner reported one General Support receipt and reply to the Lark support
mailbox and a separate Staff invitation resend and reply. The [owner acceptance
record](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance)
owns the exact scope. Live Auth and Case inbox/header evidence and ZeptoMail
feedback and suppression remain open.

<a id="case-staff-alert-drafts"></a>
## Case staff alerts

The November 18 source adds confirmed Case conversation-support assignment and
saved client-reply staff alerts, with activation off. The existing shared queue,
scalar delivery writer, transaction wake barrier and provider hold remain in use.
`enqueueCaseStaffNotice` accepts email only. `notice_scope='tax-filing-case'`
selects independent Case eligibility and a separate deterministic delivery-ID
namespace. Existing General Support and device-test IDs remain unchanged.
The [Case guide](../../apps/web/src/features/tax-filing-cases/README.md#staff-assignment-and-client-reply-alerts)
owns recipient, exact-grant, in-app read, tests and rollout rules.

Register and rehearse the new Case notice table, additive portable scope column
and check, and restricted column grants before releasing the revised shared
producer or worker, even with Case producers off. General enqueue and worker
claim statements also use the new column. Preserve registered `0017` history;
`migrations/drafts/staff-notice-delivery.sql` contains the review-only scope ALTER
extension for an existing table. No retained database or mail activation occurs
in this source checkpoint. The current EN/SW catalogs use the existing email
template and protected conversation link; `jalada la tax` follows the current
Swahili glossary. Native Swahili acceptance remains open.

### Historical November 12 drafts

The original drafts below were reviewed November 12, 2026 Pacific time.
Language review ID `20261113T070159019Z-605575` and their text/hashes remain
historical evidence. The current catalog's Swahili taxation term is `tax`.

| Alert | Locale | Subject | Body | Action |
| --- | --- | --- | --- | --- |
| Case support assignment | `en` | New case support assignment | You’ve been assigned to help with a tax filing case conversation. | Open case conversation |
| Case support assignment | `sw` | Jukumu jipya la kusaidia katika jalada la kodi | Umepewa jukumu la kusaidia kwenye mazungumzo ya jalada la kodi. | Fungua mazungumzo ya jalada |
| Client reply | `en` | New client reply in a case conversation | A client replied in a case conversation you’re assigned to. Open the conversation in Staff Workspace to read and reply. | Open case conversation |
| Client reply | `sw` | Jibu jipya la mteja katika mazungumzo ya jalada | Mteja amejibu kwenye mazungumzo ya jalada uliyopangiwa kuyashughulikia. Fungua mazungumzo kwenye sehemu ya kazi ya wafanyakazi ili usome ujumbe na kujibu. | Fungua mazungumzo ya jalada |

Both alerts use the recipient's localized Staff Workspace conversation link.
The offline fixtures used these exact URLs. To reconstruct an original draft,
write `Subject` for EN or `Mada` for SW, the subject, a blank line, the body,
a blank line, the action and the URL. End every line with LF.

```text
https://jambo-finance.example.invalid/en/staff/work/conversations/11111111-1111-4111-8111-111111111111
https://jambo-finance.example.invalid/sw/staff/work/conversations/11111111-1111-4111-8111-111111111111
```

Case owns recipient policy and the durable event. The assignment alert follows
a confirmed grant, including eligible founder self-assignment. A reply alert
follows a saved client reply. Before delivery, recheck the exact active grant,
staff eligibility and verified recipient. Staff email currently uses English
fallback because no staff email-language preference is stored. Case communication
language is a separate field. Keep client identity, contact, message content, tax details, documents
and access tokens out of both alerts. A conversation assignment grants only
its own support authority. [Assignment service](../../apps/web/src/server/tax-filing-cases/support-assignments.ts) ·
[Case conversation service](../../apps/web/src/server/tax-filing-cases/conversations.ts)

All four draft links passed the `b78898b` localized sign-in continuation check.
Vale 3.26.0 with the whole-text Harper profile found zero English findings.
Codex reviewed Tanzanian Swahili and narrowed the wording to conversation
support. Native Swahili review remains open. No live sign-in or email was tested.
The generated prethink packet recorded context and zero catalog units. The
[Staff conversation page](../../apps/web/src/app/%5Blocale%5D/%28staff%29/staff/work/conversations/%5BcaseId%5D/page.tsx)
was the destination in scope. The packet recorded no automated translation
assessment or runtime check. The dated source digests identify the context
before authoring.

| Prethink source | SHA-256 |
| --- | --- |
| Execution board | `7aa167edf9769891d0fffed2c9dce3d2daa7bd7d46a62887eb1f51cf52afac66` |
| Case assignment service | `92009564db834a8336a6cfce37a62ed7c472b91b19d7b58e3b530e1df9884b8c` |
| Case conversation service | `dc8a99aded3ca754bf6ae8c6b63b1876c74f846168ccaaac4df99432b71a2e6a` |
| Staff conversation page | `153f38c33bb99a9f860252339b14a8e7b148dc8ca6d5e864808d0fbff483b527` |

The November 12 queue notice and Claim notice prethink runs
`20261112T225431161Z-afacc8` and `20261112T231056721Z-adb974` also contained
zero catalog units. Their original briefs remain frozen inputs to the preview
manifests. The manifests record the subsequent language and rendering checks.

| Original draft checked | SHA-256 |
| --- | --- |
| Assignment EN | `61388c18ad9242a60ef2aaacf88f6e00de809a95a651e9dc26f905f15651e5ed` |
| Assignment SW | `d7a230a4e28f738a24276f7f1ae4c044c544e812afb1a94bf9004e6827123061` |
| Client reply EN | `aecfa5580c6e76da9635c8dd1f5478823153ce0af88f156c57fe455baf45a6d9` |
| Client reply SW | `33c9e099087924c49d9c4a5fa5f3f63f69b76e341ea620bba06af3d511b987fb` |

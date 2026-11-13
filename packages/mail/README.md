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

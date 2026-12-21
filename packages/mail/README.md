# Application mail

`@jambo-finance/mail` provides the ZeptoMail transport, bilingual email templates
and transaction-bound delivery queues. Web sends Auth and Staff invitation mail
directly. The separate worker processes queued Case and General Support mail.
[Worker guide](../../apps/worker/README.md).

## Build and test

From the repository root with pinned dependencies installed:

```sh
pnpm --filter @jambo-finance/mail build
pnpm --filter @jambo-finance/mail test
pnpm test mail transport
pnpm test mail transport-recipient
pnpm test mail feedback
```

Run `pnpm test mail feedback-local` with disposable local PostgreSQL server tools
available. It mounts the actual Web route in an isolated Next.js app on
loopback. It checks restricted roles, durable acknowledgment, duplicate and
conflicting events, outage retry and turning the receiver off, then removes
the fixture.
Review EN/SW catalog changes in their actual recipient context using the
[Jambo Finance language workflow](../../.agents/skills/jambo-language-review/SKILL.md).
Use the shared Guiding thread layout and protected links.

## Sending and queues

Use the approved ZeptoMail endpoint, raw Agent token and configured From.
General Support human replies route to the monitored Lark support mailbox.
The Case routing candidate uses the approved tax filings mailbox and exact delivery
marker. Auth messages and signed-out proof codes omit Reply-To.
[Protected settings](../../scripts/ci/README.md#owner-controlled-application-settings)
· [Case reference capture](../../apps/worker/README.md#case-reply-routing-and-trusted-references).

The shared direct sender validates one recipient mailbox before any provider
request, using the existing address shape, control-character and 320-byte
limits. It preserves supported addresses exactly, including mixed case and
plus tags. Invalid recipients fail locally with a generic error. This format
check does not establish verified contact or replace domain authorization.

On December 16, `pnpm test mail transport-recipient` passed its one focused
offline case. All 23 malformed inputs failed before any fake provider call;
five supported forms retained their exact payload spelling, including Unicode
and the existing 320-byte boundary. The case reads the current transport and
configuration source in memory and injects the request function. It writes no
compiled output and exercises no live provider or Auth journey. Earlier cases
were not rerun. No temporary files or running resources were created.

Enqueue on the domain transaction with `fromDrizzle(tx, sql)` and native
pg-boss job insertion. Jobs contain only a delivery ID. Producers and worker
share the configured outbound `PUBLIC_APP_ORIGIN` and `MAIL_DELIVERY_KEY`.
Use the independent `GENERAL_SUPPORT_PROOF_KEY` for proof, and retain keys
needed by pending delivery during reviewed drain or invalidation. Explicit queue
schema and grants are migrator responsibilities.

Proof ciphertext expires or is purged on acceptance, skip or consumption.
Request a new generation for failed proof mail. Notices recheck the verified
recipient and ticket or Case eligibility before sending. The worker saves
ZeptoMail's acceptance ID against the Case delivery UUID sent as `client_reference`.
An exact retry of an accepted notice makes no second send. Hold an uncertain
send for review using its original delivery UUID.

For Staff invitations, Web saves the invitation and its action ID before sending.
An exact repeat returns the saved invitation. The handler reports submission or
failure to its caller and discards the provider receipt. A deliberate reissue
creates a new token. Neither submission status establishes inbox delivery.
[Private delivery checks and retry evidence](../../docs/output/.tmp/sprint-mail-delivery-2026-12-06-xehuauby/verification.json).
[Review and recovery](../../apps/worker/README.md#delivery-review).

### Client notices after Send

Review-ready, correction, signing and filing notices can reuse
`application-mail`. The case service must write the notice intent and ID-only
job in the same transaction as the action that triggered them. Key each intent
by the retained event, notice kind and exact eligible recipient. The worker
must check that event, its current version or action status, case access and
verified contact before sending and again after a wait. Use the protected
case link and omit tax figures, document names, instructions and attachments.

The shared `renderCasePostSendNotice` entry in `@jambo-finance/mail/render`
uses `kind`, `locale`, `taxFilingCaseId`, configured `origin`, service-built
`actionUrl` and `sentAt` (`Date`). It supports `review-ready`, `document-request`,
`replacement-needed`, `signature-request` and `filing-update`. Web and the worker
share these catalogs. Only `sw` selects Swahili; other values use English.
The exact protected action is
`/{locale}/dashboard/tax-filing-cases/{caseId}/conversation` on that origin,
without a query or fragment. A bound `document-request` also requires
`fileRequestId` and the exact requested-files path documented below. A bound
`replacement-needed` uses its existing `replacementRequestId` path. Neither
link grants access or return authority.

Return `request-changes` events go to the responsible preparation team. They
must not become Client document notices. Signing's current signer/version and
Case's request or jurisdiction/attempt checks remain with their domain services.
Native wording, signer authority and current signing/status content at the
protected destination remain acceptance gates.
Use `pnpm test mail post-send` and `pnpm test mail rendering` after building Mail.
[Renderer checks, EN/SW exports and limits](../../docs/output/.tmp/email-post-send-2026-12-07.jcwssogu/verification.json).

Review-ready, replacement-needed and filing-update use separate saved events and delivery kinds.
Review-ready binds the approved return to the Client grant. Replacement-needed
binds the saved page request to the named Client's current verified contact and
membership revision. Filing-update binds the exact saved federal acceptance
event to the current Client publication grant and verified contact. It carries
no filing details. Local capture writes the exact notice in the same transaction
as its saved Case event and leaves it outside `application-mail`. The existing
capture helper processes only that notice and checks its current authorization
twice. Document requests now use the saved private request and its named Client;
signing remains separate from this Case delivery path.
The existing `case-reply` kind requires a conversation message and supplies
references for Lark reply matching. Reuse the current acceptance receipt and
held-send review. Hold uncertain submissions and verify recipient suppression
separately from complaint recording before live sends. Before enabling a
producer, verify that every consumer and the rollback worker can process that
delivery kind.
Use the existing Mail and worker suites with a fictional sender for the joined
check, including a repeated event, stale access, a saved receipt and an
uncertain submission.

After building Mail and Worker, run `pnpm test mail review-ready` and
`pnpm test worker review-ready`, or `pnpm test mail replacement-needed` and
`pnpm test worker replacement-needed`. The filing pair is
`pnpm test mail filing-update` and `pnpm test worker filing-update`.

The regular local Staff route accepts `JAMBO_LOCAL_REPLACEMENT_NOTICE_CAPTURE_CASE_ID`
only for the configured second fictional Intake case on the exact localhost
origin. It also needs the replacement feature, current Staff and preview grants,
and a checked saved W-2. Reviewed-return capture uses
`JAMBO_LOCAL_REVIEWED_RETURN_CAPTURE_CASE_ID` with the matching reviewed-return
case, protected practice PDFs and current grants. Its review-ready and practice
filing notice switches remain separate. Keep live notice switches off during
these rehearsals.

The opt-in Account browser checks use
the existing `pnpm test account browser-guided-intake` section, a trusted
processor profile, disposable PostgreSQL on a Unix socket and capture-only
delivery. Set `JAMBO_ACCOUNT_REVIEW_READY_MAIL=in-app` for the approved copy or
`JAMBO_ACCOUNT_REPLACEMENT_NOTICE=in-app` for the saved W-2 page request.
To check the replacement title, open the captured link printed by the runner.
To test Send as well, supply `JAMBO_ACCOUNT_REPLACEMENT_IMAGE_SHA256` for the
fictional PNG you will select. Send the checked replacement in the in-app
browser, then open the printed Staff link for its saved package.
Set `JAMBO_ACCOUNT_FILING_UPDATE_MAIL=1` for the captured federal-acceptance
notice and native Client sign-in to the same Case and Dashboard filing status.
Choose `JAMBO_ACCOUNT_FILING_UPDATE_MAIL_LOCALE=en|sw` (English by default).
The automated mode measures 20 warm Case opens and Dashboard returns per locale;
the existing `in-app` mode remains a separate functional check.
The captured filing journey passed with one notice across an exact event retry,
native sign-in and separate federal/state Dashboard status in both EN and SW.
All 80 warm actions passed without failures. Case/Dashboard p95 was
1.017/0.206 seconds in EN and 0.885/0.204 seconds in SW on controlled local
desktop Chromium. Repeated Auth timing, receipt opening and physical-device or
production acceptance remain outside this result. Live sending and retained
database activation remain off.
[Captured notice checks, findings and limits](../../docs/output/.tmp/review-ready-mail-2026-12-07/verification.json).

#### Event and destination handoff

The December 14 source-only review found no missing Mail validation for the
saved events. The existing named cases cover exact retry bindings, changed
recipients and access revisions, rejected private fields and protected
destinations. The entries below include the December 15 joined results. This
Mail update changed only this guide; it reopened no code or earlier checks.

All paths below receive the admitted locale and configured origin. They grant
no access; the owning service rechecks the saved event and current recipient.

| Notice | Saved binding and protected destination | Remaining connection and owner |
| --- | --- | --- |
| Document request | `fileRequestId` and the exact Client binding; `/dashboard/tax-filing-cases/{caseId}/requested-files/{requestId}`. | The December 15 [ordinary private-request check](../../apps/web/README.md#ordinary-private-file-request-check) retained one request and one Mail job across exact retry. Its protected read admitted the named Client's link for the current Mail attempt. Mail delivery and automatic wake remain unverified. |
| Replacement | Saved replacement request plus recipient; `/dashboard/tax-filing-cases/{caseId}/intake?replacementRequestId={requestId}`. No `current` discovery link in mail. | The December 15 [joint W-2 notice check](../../apps/web/src/features/tax-filing-cases/README.md#texas-joint-w-2-replacement), `pnpm test cases joint-w2-notice`, retained one exact request and one queued job, checked the link twice through the private Web socket and captured one message, without another upload or Send. It requires explicit server-selected joint authority; general startup leaves that policy off. Live inbox and broader delivery remain unverified. |
| Filing update | Saved federal acceptance event, Client publication grant and recipient; `/dashboard/tax-filing-cases/{caseId}/conversation`. | Case must publish the eligible ordinary saved filing event and supply its current-event read. `recordPracticeFilingEvent` has the existing notice hook; `recordManualFilingEvidence` does not. Web and Worker must join the ordinary read. Keep federal and state eligibility separate. |
| Practice signing | Saved Identity request, named signer, grant and identity revisions, approval, return/review and unsigned form version; `/dashboard?practiceReturn={caseId}&returnVersionId={versionId}&reviewRevision={revision}`. | Identity owns an ordinary product issuer and current signing event. The existing Mail types and fixture capture do not supply a durable delivery record or restart-safe retry. Ordinary signing delivery remains held. |

`readProtectedNoticeLink` now supports review-ready, ordinary document requests
and the explicitly selected joint replacement policy. A private-file-request
setting alone grants no replacement authority, and general startup does not
select the joint policy. Filing still needs its ordinary current-event branch;
a manual filing event must not be passed to the practice filing reader. Case
owns event authority, Web owns protected admission, Worker owns delivery, and
Monorepo coordinates their shared inputs. These results do not establish live
inbox receipt, broader delivery or new browser timings. No additional route,
Mail field or validation helper is needed for the events already proved.

<a id="private-file-request-wording-ready-delivery-held"></a>
### Private document-request notice

Reuse the three captured notices and the bilingual filing result above without
replaying them. The new `document-request` notice uses Case's saved multi-file
request and the exact named Client. Live sending remains off.

The active EN/SW catalogs use the count-neutral wording below for one or several
files. The bound email retains the generic preheader, category and team footer,
and omits the separate Case-reference detail row. Private instructions, names,
slots, figures and receipts stay inside the signed-in case.

| Field | English | Swahili |
| --- | --- | --- |
| Subject | A document request in your case \| Jambo Finance | Ombi la hati katika jalada lako \| Jambo Finance |
| Heading | A document request in your case | Ombi la hati katika jalada lako |
| Introduction | Open your case to read the request and the next steps. | Fungua jalada lako usome ombi hilo na hatua zinazofuata. |
| Action | Open case | Fungua jalada |
| Advisory | Upload documents through your account. Do not attach tax documents to an email. If this email arrives again, check the current status in your case. | Pakia nyaraka kupitia akaunti yako. Usiambatishe nyaraka za tax kwenye barua pepe. Ukipokea barua pepe hii tena, angalia hali ya sasa kwenye jalada lako. |

The service builds the authenticated link on its configured origin through
`clientRequestedFilesPath`:
`/{locale}/dashboard/tax-filing-cases/{caseId}/requested-files/{requestId}`.
Pass the saved request as `fileRequestId` to `renderCasePostSendNotice`.
The renderer accepts only that exact origin, locale, Case and request, without
queries or fragments. It refuses mixed replacement/file bindings. Historical
unbound gallery samples still use the conversation fallback. Native sign-in
preserves the destination; Case rechecks the intended Client and current
request, submission, assignment and verified contact before delivery. Use that
Client's matching current Case language preference, with English fallback.

`DocumentRequestNoticeInput` contains only `fileRequestId`, `taxFilingCaseId`,
`recipientUserId`, `membershipRevision`, `recipientEmail`, `locale` and `origin`.
Capture fixtures call
`enqueueDocumentRequestNotice(fromDrizzle(transaction, sql), publication,
'capture-only')` on the request's own transaction. The saved request UUID is
`source_id`; exact retries retain one immutable binding. Capture creates no
`application-mail` job and cannot become queued on a retry. The ordinary queue
mode creates the existing ID-only job; generic manual replay excludes this kind.
Use registered migration `0041` and the existing Mail and Worker named sections:
`pnpm test mail document-request` and `pnpm test worker document-request`.
The new package builds, 10 Mail cases, four Worker cases and both disposable
migration checks passed. The
[captured request proof](../../docs/output/.tmp/account-browser/run-Z6Ttqt/review.json)
followed one actual message link through native password/authenticator sign-in
to the same saved request for the named Client. It recorded one capture, two
current publication checks, generic signed-out metadata, no external browser
requests and closed fixture resources. No prior notice was repeated.

The earlier browser result proves the capture composition. The December 15
ordinary request result above separately proves native creation, exact retry
and the current Mail lease read, with one queued job. It did not run mail
delivery. Case owns request authority, Web owns protected admission, Worker
owns delivery, and Monorepo owns composition. Automatic wake, live inbox and
broader delivery remain unverified; a setting alone is not evidence of delivery.

December 10 checks: the selected complete English text passed
[Vale with no findings](../../docs/output/.tmp/email-private-file-request-2026-12-10/vale.json).
The count-neutral EN/SW message was read in context, and the new named Mail
checks render both languages with their exact links. Native Swahili approval
and messaging-service appearance remain separate.
The receipt preserves the exact checked text; its redundant temporary copy was
removed. That wording review needed no app, browser, database or provider run.

#### Generic link preview for the joined walkthrough

These cards match the route's generic metadata. They show only brand, title
and description. Keep Client names, case references, request instructions,
file details, figures, thumbnails and
the private URL path out of the card. The exact saved request URL belongs only
in its private click target and grants no access.

English:

> **Upload requested files | Jambo Finance**
>
> Open your case to read the request and the next steps.

Swahili:

> **Pakia faili zilizoombwa | Jambo Finance**
>
> Fungua jalada lako usome ombi hilo na hatua zinazofuata.

Account applied these values to the existing route's page, Open Graph and
Twitter metadata, retaining `noindex, nofollow`. Those fields use only locale
and fixed product copy; they do not read the request or its instruction.
An actual messaging-service unfurl has not been observed.

Journey can show the card and the bound `document-request` email in its one
captured practice preview, using the same saved request URL, then continue
through native sign-in to the dedicated form. Use the fake sender and separate
capture lane, not a live send. The existing wording receipt also holds the
generic cards and their zero-finding English check. Reuse the
[EN/SW private-request and checked-preview results](../../docs/output/.tmp/staff-handoff-2026-12-06/verification.json)
for the completed app steps. Its worksheet screenshots contain fictional
private context and are not card artwork. Keep live document-request email off;
do not replay the three passing notices or start a second Mail/browser rehearsal.

#### Signing-request preparation

The existing legal `signature-request` EN/SW template stays unconnected. The
practice invitation uses the distinct `identity_practice_signing_request`
event from registered migration `0045`, separate from the confirmation receipt.
Identity's saved-event check passed: the named signer reopened the same request
after native sign-in, an exact retry reused it, and changed contact, approval
or signer grant stopped access. Its resources are closed.
[Saved-request proof](../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-g7o02ru_/settlement.json).
The Mail types are
`PracticeSigningRequestNoticeInput` (address-free event) and
`PracticeSigningRequestDeliveryInput` (guarded in-memory contact plus server
origin). They bind the actual event, intended recipient, membership, signer
grant/revision, identity revisions, approval, return/review and unsigned Form
8879 version. `deliveryMode` is capture-only. The current publication matches
these types and returns a required `protectedPath`. Reject a missing path;
keep `taxYear`, the full `expected` record, identity evidence, quiz results,
documents and figures out. This adds no ordinary signing queue kind, job,
provider sender or signer authority.

The practice catalogs use this reviewed packet, leaving the legal signing
catalog unchanged:

| Field | English | Swahili draft |
| --- | --- | --- |
| Subject | Practice confirmation \| Jambo Finance | Uthibitisho wa mazoezi \| Jambo Finance |
| Heading | Practice confirmation | Uthibitisho wa mazoezi |
| Introduction | Open the practice confirmation in your account. | Fungua uthibitisho wa mazoezi kwenye akaunti yako. |
| Action | Open practice confirmation | Fungua uthibitisho wa mazoezi |
| Advisory | This is a practice record. It does not verify identity, create a signature or file a return. If this email arrives again, check the current status in your case. | Rekodi hii ni ya mazoezi tu. Haihakiki utambulisho, haisaini nyaraka wala haiwasilishi ritani ya tax. Ukipokea barua pepe hii tena, angalia hali ya sasa kwenye jalada lako. |

The selected English passed Vale with no findings; the existing wording receipt
retains that exact input and the packet. Native Swahili and qualified signing
approval remain separate. This packet is not a live signing invitation.

Identity's `withOwnPracticeSigningRequest` admission and its
`readPracticeSigningRequest(transaction, eventId, expected, recipientUserId)`
callback own the exact current signer and version. The read must run inside
that admission wrapper; calling it alone is not signer authorization. A null
result stops delivery and must not fall back to the conversation or another
recipient.
The saved event keeps a contact fingerprint; only the guarded delivery read
returns the verified address in memory after comparing that fingerprint. Never
infer a spouse or the Case owner as recipient. The private fixture can save the
request before sign-in against the exact current signer grant. The guarded
delivery read uses that fictional signer's own native session inside the test
child, separate from the signed-out browser opening the link. There is no
application issuer.
Its existing protected practice destination is
`/{locale}/dashboard?practiceReturn={caseId}&returnVersionId={versionId}&reviewRevision={revision}`.
Identity supplies the non-localized `protectedPath`.
`renderPracticeSigningRequestNotice` in `@jambo-finance/mail/render` takes
`deliveryMode: 'capture-only'`, admitted `locale`, `taxFilingCaseId`,
`returnVersionId`, `reviewRevision`, `protectedPath`, configured `origin` and
`sentAt` (`Date`). It compares the path exactly with the saved Case, return
version and review revision, then adds the locale and canonical origin. It
rejects extra fields, extra or duplicate query keys, fragments, invalid
revisions and noncanonical identifiers. The dedicated practice catalogs reuse
the adaptive light/dark layout without a Case detail row.
This path carries no signer authority; the signed-in account must still satisfy
Identity's current grant and exact-version checks.
The generic signing renderer still rejects that Dashboard URL. The practice
capture uses no ordinary Mail delivery row, job, provider or live recipient.
The existing shared fixture must read the complete saved binding twice through
Identity's admission, compare the current address and path, and append the
fake message only after the final transaction commits. Its retained capture
ledger must share one pending operation for an exact retry. That protects
retries within the fixture lifetime, not across process restarts.

Run `pnpm test mail practice-signing-request` after the coordinated Mail build.
It checks both languages, the exact HTML/plain-text action, adaptive markup,
private-field exclusion and malformed destinations. The separate
`pnpm test identity practice-signing-invitation` selection reuses the existing
Identity fixture and shared capture adapter, without repeating the saved-event
or earlier notice checks.

On December 11 the coordinated Mail build and all five new Mail checks passed.
The captured join passed 2/2: changing contact during rendering produced zero
messages; exact reissue and concurrent retry produced one; its Swahili link
admitted the named signer and exact form; withdrawing the signer grant stopped
another capture. No ordinary delivery queue was installed, and the disposable
resources are closed. That check used native service admission with a modeled
approved-return reader. The later captured invitation walkthrough in the
existing notice evidence used the real reader and signed-out password and
authenticator flow to the same named spouse and unsigned Form 8879. The
December 14 contract review reused that result; it ran no browser or new warm
measurement. A product issuer, legal signing method and live delivery remain
separate. Source stays uncommitted; no real email or provider
settings changed.
[Captured invitation result](../../docs/output/.tmp/intensive-sprint-2026-12-05/household-in-app-tn680_28/run-88gu2dej/settlement.json).

## Case staff alerts

<a id="case-staff-alert-drafts"></a>

Assignment and client-reply alerts use shared Staff email delivery with the
`tax-filing-case` scope and an English fallback. Case delivery is email only.
The worker and producers require the scope column, queue and restricted grants
even with the Case producer off. Keep shared alerts off pending owner acceptance
of feedback review and suppression.
[Case eligibility](../../apps/web/src/features/tax-filing-cases/README.md#staff-assignment-and-client-reply-alerts)
· [Worker prerequisites](../../apps/worker/README.md#staff-workspace-notice-delivery).

## Case reply delivery trace

Keep `CASE-0513699-K7M4` held. The receiving-server event was matched to the
exact Client Reference. The original acknowledgment and any database exception
are unavailable. Treat the saved receipt, inbox result, voluntary Lark reply
and feedback as distinct evidence. [Held attempt and owner evidence](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#case-notice-and-reply-to-lark).

### ZeptoMail feedback rehearsal

The local receiver authenticates the exact HTTP body and Agent and acknowledges
only a committed receipt. Duplicate decoded payloads collapse to one receipt.
Different payloads under the same webhook ID are retained as conflicts.
A complaint enters review without an inferred recipient. Match exact Agent,
delivery and recipient before suppression or resend decisions.
The current Web route uses `ZEPTOMAIL_FEEDBACK_ENABLED`,
`ZEPTOMAIL_FEEDBACK_AGENT_KEY`, `ZEPTOMAIL_FEEDBACK_SIGNING_KEY` and a dedicated
`ZEPTOMAIL_FEEDBACK_DATABASE_URL`. The flag defaults to off. The database
connection inserts receipts only. A separate review role reads the aggregate
view. Migration `0026` is registered locally. Runtime role provisioning and the
protected release settings remain separate steps.
[Registered feedback migration](../../apps/web/migrations/0026_zeptomail_feedback_receipts.sql)
· [Founder review policy](../../docs/architecture/ARCHITECTURE.md#mail-setup-now-and-feedback-ui-later).

### Complaint receiver release and owner verification

The receiver release requires the public signed POST route, approved receipt
migration, narrow insert and founder read access, reviewed Web settings for
the Agent and Authentication Key, and a verified provider setup exchange.
Use the [protected release process](../../scripts/ci/README.md#manual-controls-and-protected-deployment).

For the first live release after the VPS move, keep the public URL
`https://jambofinance.com/api/mail-feedback/zeptomail`. Enable the receiver in
the replacement server's protected Web settings after its release and rollback
checks pass. Before connecting Zoho, keep a rollback release that can serve the
same signed route and write to the same receipt table. The insert-only database
role connects over verified TLS. If the feedback database moves, restore its
receipts and review permissions before enabling the route. After switching
traffic, verify that a repeated signed test produces one review and that an
unsigned request is rejected.
[Shared-edge recovery checks](../../scripts/ci/README.md#proposed-shared-leaseweb-edge)

Keep both shared alerts off. The owner runs the following VPS checks before and
after the approved release. Both flags should report `OFF`:

```sh
sudo readlink /etc/jambo-finance/deployment/current
sudo -H docker --host unix:///var/run/docker.sock exec jambo-finance-web node -e '
  for (const key of ["CASE_SUPPORT_QUEUE_NOTICE_ENABLED", "GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED"]) {
    const value = process.env[key];
    const off = value === undefined || value === "false";
    console.log(key + "=" + (off ? "OFF" : "REVIEW"));
    if (!off) process.exitCode = 1;
  }'
```

Enter approved new Web keys only after the helper supports them. Use the
existing protected file and deployment lock:

```sh
sudo -H /bin/bash -p -c '
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  umask 077
  exec flock -n /run/lock/jambo-finance-deploy.lock \
    nano --ignorercfiles /etc/jambo-finance/runtime/web.env
'
```

After deployment, require 401 from the unsigned form probe:

```sh
curl --silent --show-error --max-time 10 --output /dev/null \
  --write-out 'Unsigned POST HTTP %{http_code}\n' \
  --header 'Content-Type: application/x-www-form-urlencoded' \
  --data-raw 'event=%7B%7D' https://jambofinance.com/api/mail-feedback/zeptomail
```

In Zoho CPaaS, configure the Webhook for the approved Agent using its
Authentication Key. Verify the HTTPS endpoint, select Email → Feedback loop,
and leave the optional Authorization header empty for HMAC-only intake. Use
**Send Test → Soft bounce** and match the committed `bounce-review` receipt.
[Provider setup and signature contract](https://www.zoho.com/cpaas/help/webhooks.html).

After the approved release, verify complaint recording from an interactive
owner VPS terminal with Python 3. Enter the expected `mailagent_key` and
matching webhook Authentication Key at the hidden prompts. Record the
synthetic ID and keep the result classified as an operator test.

```sh
python3 - <<'PY'
import base64, getpass, hashlib, hmac, http.client, json, time, uuid
from urllib.parse import quote, urlencode

with open("/dev/tty", "w") as tty:
    agent = getpass.getpass("Expected webhook Agent identifier: ", stream=tty)
    key = getpass.getpass("Zoho webhook Authentication Key: ", stream=tty)
if not agent or not key:
    raise SystemExit("Both inputs are required.")
probe = "jambo-synthetic-complaint-" + uuid.uuid4().hex
event = {"mailagent_key": agent, "webhook_request_id": probe, "event_name": ["fbl_complaint"],
         "event_message": [{"request_id": probe + "-message", "email_info": {"object": "fbl_complaint"},
                            "event_data": [{"object": "fbl_complaint", "details": []}]}]}
body = urlencode({"event": json.dumps(event, separators=(",", ":"))}).encode("ascii")
signature = quote(base64.b64encode(hmac.digest(key.encode(), body, hashlib.sha256)).decode(), safe="")
print("Synthetic webhook ID:", probe, flush=True)
for attempt in (1, 2):
    headers = {"Content-Type": "application/x-www-form-urlencoded",
               "producer-signature": f"ts={int(time.time()*1000)};s={signature};s-algorithm=HmacSHA256"}
    conn = http.client.HTTPSConnection("jambofinance.com", timeout=10)
    try:
        conn.request("POST", "/api/mail-feedback/zeptomail", body=body, headers=headers)
        response = conn.getresponse()
        print("Attempt", attempt, "HTTP", response.status)
        if response.status != 200:
            raise SystemExit("Stop and review this test ID before retrying.")
    finally:
        conn.close()
PY
```

In an authorized founder review session, expect exactly one `complaint-review`
row with `variant_count = 1`. Use the Zoho Soft bounce webhook ID separately
and expect `bounce-review`:

```sql
\prompt 'Agent identifier: ' agent
\prompt 'Webhook ID: ' hook
SELECT review_state, variant_count, first_received_at
FROM public.mail_feedback_review
WHERE agent_key = :'agent' AND webhook_request_id = :'hook';
```

Live provider complaint delivery and address-level suppression still require
evidence before shared alert activation.

## Mail checkpoints

[Release and live acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance)
· [EN/SW gallery manifest](../../docs/output/react-email-templates-2026-11-11/manifest.json)
· [Support queue and Claim verification](../../docs/output/general-support-experience-2026-11-12/verification.md)
· [Original reviewed drafts and exact hashes](https://github.com/Jambo-Finance/jambo-finance/blob/b7727b1a486a643e0bec9abf5f59924d0e017c72/packages/mail/README.md#L141-L199).

On December 7 all seven rehearsal checks passed with registered migration
`0026`. The migration rolled back cleanly after an injected failure and
applied once on retry. The ordinary local app also passed with separate
fictional settings and an isolated database. The unsigned request returned
401, the signed request and its retry returned 200, and the reviewer found one
committed complaint review. Public Zoho verification remains a release check.
[Local rehearsal evidence](../../docs/output/.tmp/zeptomail-feedback-route-2026-12-07-4oknifuo/verification.json).

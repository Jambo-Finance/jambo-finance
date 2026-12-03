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
pnpm test mail feedback
```

Run `pnpm test mail feedback-local` with disposable local PostgreSQL server tools
available. It starts a loopback receiver, tests durable acknowledgment,
duplicates, conflicts and an outage retry, and removes its fixture.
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

Enqueue on the domain transaction with `fromDrizzle(tx, sql)` and native
pg-boss job insertion. Jobs contain only a delivery ID. Producers and worker
share the configured outbound `PUBLIC_APP_ORIGIN` and `MAIL_DELIVERY_KEY`.
Use the independent `GENERAL_SUPPORT_PROOF_KEY` for proof, and retain keys
needed by pending delivery during reviewed drain or invalidation. Explicit queue
schema and grants are migrator responsibilities.

Proof ciphertext expires or is purged on acceptance, skip or consumption.
Request a new generation for failed proof mail. Notices recheck the verified
recipient and ticket or Case eligibility before sending. The worker records
provider acceptance as `zeptomail:<request_id>`. Correlate an uncertain send
using its delivery UUID in `client_reference` and keep it held for review.
[Review and recovery](../../apps/worker/README.md#delivery-review).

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
[Feedback schema draft](../../apps/web/migrations/drafts/zeptomail-feedback.sql)
· [Founder review policy](../../docs/architecture/ARCHITECTURE.md#mail-setup-now-and-feedback-ui-later).

### Complaint receiver release and owner verification

The receiver release requires the public signed POST route, approved receipt
migration, narrow insert and founder read access, reviewed Web settings for
the Agent and Authentication Key, and a verified provider setup exchange.
Use the [protected release process](../../scripts/ci/README.md#manual-controls-and-protected-deployment).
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

The November 30 feedback rehearsal passed seven local PostgreSQL 18.7 checks.
The public receiver and live complaint review remain pending.

CREATE TABLE "mail_feedback_receipt" (
	"agent_key" text NOT NULL,
	"webhook_request_id" text NOT NULL,
	"payload_sha256" text NOT NULL,
	"events" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_feedback_receipt_pkey" PRIMARY KEY("agent_key","webhook_request_id","payload_sha256"),
	CONSTRAINT "mail_feedback_agent_ck" CHECK ("mail_feedback_receipt"."agent_key" ~ '^[A-Za-z0-9._:-]+$' AND char_length("mail_feedback_receipt"."agent_key") <= 512),
	CONSTRAINT "mail_feedback_webhook_ck" CHECK ("mail_feedback_receipt"."webhook_request_id" ~ '^[A-Za-z0-9._:-]+$' AND char_length("mail_feedback_receipt"."webhook_request_id") <= 512),
	CONSTRAINT "mail_feedback_hash_ck" CHECK ("mail_feedback_receipt"."payload_sha256" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "mail_feedback_events_ck" CHECK (jsonb_typeof("mail_feedback_receipt"."events") = 'array'
    AND jsonb_array_length("mail_feedback_receipt"."events") BETWEEN 1 AND 4096
    AND octet_length("mail_feedback_receipt"."events"::text) <= 2097152)
);
--> statement-breakpoint
CREATE VIEW "public"."mail_feedback_review" AS (
  SELECT agent_key, webhook_request_id,
         CASE WHEN count(*) > 1 THEN 'payload-conflict'
              WHEN bool_or(events @> '[{"kind":"complaint-review"}]'::jsonb) THEN 'complaint-review'
              ELSE 'bounce-review'
         END AS review_state,
         count(*) AS variant_count,
         min(received_at) AS first_received_at
  FROM public.mail_feedback_receipt
  GROUP BY agent_key, webhook_request_id
);
--> statement-breakpoint
REVOKE ALL ON public.mail_feedback_receipt, public.mail_feedback_review FROM PUBLIC;

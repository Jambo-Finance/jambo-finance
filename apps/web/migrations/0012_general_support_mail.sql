CREATE TABLE "mail_delivery" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"source_id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"requester_user_id" text,
	"requester_guest_id" uuid,
	"recipient_email" text NOT NULL,
	"locale" text NOT NULL,
	"origin" text NOT NULL,
	"challenge_generation" integer,
	"encrypted_payload" text,
	"payload_purged_at" timestamp with time zone,
	"payload_purge_reason" text,
	"expires_at" timestamp with time zone,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"attempt_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"provider_message_id" text,
	"last_attempt_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"skipped_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"last_failure_code" text,
	"skip_reason" text,
	"replay_count" integer DEFAULT 0 NOT NULL,
	"replay_review_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "mail_delivery_kind_ck" CHECK ("mail_delivery"."kind" IN ('proof-code','received','staff-reply','resolved')),
	CONSTRAINT "mail_delivery_recipient_ck" CHECK (("mail_delivery"."requester_user_id" IS NOT NULL AND "mail_delivery"."requester_guest_id" IS NULL)
    OR ("mail_delivery"."requester_user_id" IS NULL AND "mail_delivery"."requester_guest_id" IS NOT NULL)),
	CONSTRAINT "mail_delivery_email_ck" CHECK ("mail_delivery"."recipient_email" ~ '[^[:space:]]' AND "mail_delivery"."recipient_email" !~ '[[:cntrl:]]'
    AND octet_length("mail_delivery"."recipient_email") <= 320),
	CONSTRAINT "mail_delivery_locale_ck" CHECK ("mail_delivery"."locale" IN ('en','sw')),
	CONSTRAINT "mail_delivery_origin_ck" CHECK ("mail_delivery"."origin" ~ '[^[:space:]]' AND "mail_delivery"."origin" !~ '[[:cntrl:]]' AND octet_length("mail_delivery"."origin") <= 2048),
	CONSTRAINT "mail_delivery_payload_ck" CHECK (("mail_delivery"."kind" = 'proof-code' AND "mail_delivery"."requester_guest_id" IS NOT NULL
    AND "mail_delivery"."challenge_generation" IS NOT NULL AND "mail_delivery"."challenge_generation" > 0 AND "mail_delivery"."expires_at" IS NOT NULL
    AND ("mail_delivery"."encrypted_payload" IS NOT NULL OR "mail_delivery"."payload_purged_at" IS NOT NULL))
    OR ("mail_delivery"."kind" != 'proof-code' AND "mail_delivery"."challenge_generation" IS NULL AND "mail_delivery"."expires_at" IS NULL AND "mail_delivery"."encrypted_payload" IS NULL)),
	CONSTRAINT "mail_delivery_ciphertext_ck" CHECK ("mail_delivery"."encrypted_payload" IS NULL OR octet_length("mail_delivery"."encrypted_payload") <= 256),
	CONSTRAINT "mail_delivery_purge_ck" CHECK (
    ("mail_delivery"."kind" != 'proof-code' AND "mail_delivery"."payload_purged_at" IS NULL AND "mail_delivery"."payload_purge_reason" IS NULL)
    OR ("mail_delivery"."kind" = 'proof-code' AND "mail_delivery"."encrypted_payload" IS NOT NULL AND "mail_delivery"."payload_purged_at" IS NULL
      AND "mail_delivery"."payload_purge_reason" IS NULL AND "mail_delivery"."state" NOT IN ('accepted','skipped'))
    OR ("mail_delivery"."kind" = 'proof-code' AND "mail_delivery"."encrypted_payload" IS NULL AND "mail_delivery"."payload_purged_at" IS NOT NULL
      AND "mail_delivery"."payload_purge_reason" IS NOT NULL AND (
        ("mail_delivery"."payload_purge_reason" = 'accepted' AND "mail_delivery"."state" = 'accepted')
        OR ("mail_delivery"."payload_purge_reason" = 'skipped' AND "mail_delivery"."state" = 'skipped')
        OR ("mail_delivery"."payload_purge_reason" = 'expired' AND "mail_delivery"."expires_at" <= "mail_delivery"."payload_purged_at")
        OR "mail_delivery"."payload_purge_reason" = 'consumed'))),
	CONSTRAINT "mail_delivery_state_ck" CHECK ("mail_delivery"."state" IN ('pending','sending','accepted','skipped','failed')),
	CONSTRAINT "mail_delivery_attempts_ck" CHECK ("mail_delivery"."attempts" >= 0 AND "mail_delivery"."revision" > 0 AND "mail_delivery"."replay_count" >= 0),
	CONSTRAINT "mail_delivery_lease_ck" CHECK (("mail_delivery"."state" = 'sending' AND "mail_delivery"."attempt_token" IS NOT NULL AND "mail_delivery"."lease_expires_at" IS NOT NULL)
    OR ("mail_delivery"."state" != 'sending' AND "mail_delivery"."attempt_token" IS NULL AND "mail_delivery"."lease_expires_at" IS NULL)),
	CONSTRAINT "mail_delivery_outcome_ck" CHECK (
    ("mail_delivery"."state" IN ('pending','sending') AND "mail_delivery"."accepted_at" IS NULL AND "mail_delivery"."skipped_at" IS NULL AND "mail_delivery"."failed_at" IS NULL)
    OR ("mail_delivery"."state" = 'accepted' AND "mail_delivery"."accepted_at" IS NOT NULL AND "mail_delivery"."skipped_at" IS NULL AND "mail_delivery"."failed_at" IS NULL AND "mail_delivery"."provider_message_id" IS NOT NULL)
    OR ("mail_delivery"."state" = 'skipped' AND "mail_delivery"."accepted_at" IS NULL AND "mail_delivery"."skipped_at" IS NOT NULL AND "mail_delivery"."failed_at" IS NULL AND "mail_delivery"."skip_reason" IS NOT NULL)
    OR ("mail_delivery"."state" = 'failed' AND "mail_delivery"."accepted_at" IS NULL AND "mail_delivery"."skipped_at" IS NULL AND "mail_delivery"."failed_at" IS NOT NULL AND "mail_delivery"."last_failure_code" IS NOT NULL)),
	CONSTRAINT "mail_delivery_failure_ck" CHECK ("mail_delivery"."last_failure_code" IS NULL OR "mail_delivery"."last_failure_code" IN ('transport-failed','payload-invalid','attempts-exhausted','eligibility-unavailable','interrupted')),
	CONSTRAINT "mail_delivery_skip_ck" CHECK ("mail_delivery"."skip_reason" IS NULL OR "mail_delivery"."skip_reason" IN ('expired','superseded','consumed','revoked','recipient-unavailable','origin-mismatch','source-unavailable')),
	CONSTRAINT "mail_delivery_time_ck" CHECK (isfinite("mail_delivery"."created_at") AND isfinite("mail_delivery"."updated_at")
    AND ("mail_delivery"."expires_at" IS NULL OR isfinite("mail_delivery"."expires_at"))
    AND ("mail_delivery"."payload_purged_at" IS NULL OR (isfinite("mail_delivery"."payload_purged_at") AND "mail_delivery"."payload_purged_at" >= "mail_delivery"."created_at"))
    AND ("mail_delivery"."lease_expires_at" IS NULL OR isfinite("mail_delivery"."lease_expires_at"))
    AND ("mail_delivery"."last_attempt_at" IS NULL OR isfinite("mail_delivery"."last_attempt_at"))
    AND ("mail_delivery"."accepted_at" IS NULL OR isfinite("mail_delivery"."accepted_at"))
    AND ("mail_delivery"."skipped_at" IS NULL OR isfinite("mail_delivery"."skipped_at"))
    AND ("mail_delivery"."failed_at" IS NULL OR isfinite("mail_delivery"."failed_at")))
);

--> statement-breakpoint
CREATE TABLE "general_support_guest_access" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"viewer_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"guest_id" uuid NOT NULL,
	"email" text NOT NULL,
	"browser_digest" text NOT NULL,
	"existing_ticket" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"challenge_generation" integer DEFAULT 1 NOT NULL,
	"verified_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "general_support_guest_digest_ck" CHECK ("general_support_guest_access"."browser_digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "general_support_guest_state_ck" CHECK ("general_support_guest_access"."state" IN ('pending','verified','closed')),
	CONSTRAINT "general_support_guest_revision_ck" CHECK ("general_support_guest_access"."revision" > 0 AND "general_support_guest_access"."challenge_generation" > 0),
	CONSTRAINT "general_support_guest_email_ck" CHECK (octet_length("general_support_guest_access"."email") BETWEEN 3 AND 254 AND "general_support_guest_access"."email" !~ '[[:cntrl:]]'),
	CONSTRAINT "general_support_guest_proof_ck" CHECK (
    ("general_support_guest_access"."state" = 'pending' AND "general_support_guest_access"."verified_at" IS NULL AND "general_support_guest_access"."expires_at" IS NULL)
    OR ("general_support_guest_access"."state" = 'verified' AND "general_support_guest_access"."verified_at" IS NOT NULL AND "general_support_guest_access"."expires_at" IS NOT NULL AND "general_support_guest_access"."expires_at" > "general_support_guest_access"."verified_at")
    OR ("general_support_guest_access"."state" = 'closed' AND (("general_support_guest_access"."verified_at" IS NULL AND "general_support_guest_access"."expires_at" IS NULL)
      OR ("general_support_guest_access"."verified_at" IS NOT NULL AND "general_support_guest_access"."expires_at" IS NOT NULL AND "general_support_guest_access"."expires_at" > "general_support_guest_access"."verified_at")))),
	CONSTRAINT "general_support_guest_closed_ck" CHECK (("general_support_guest_access"."state" = 'closed') = ("general_support_guest_access"."closed_at" IS NOT NULL)),
	CONSTRAINT "general_support_guest_time_ck" CHECK (isfinite("general_support_guest_access"."created_at") AND isfinite("general_support_guest_access"."updated_at")
    AND "general_support_guest_access"."updated_at" >= "general_support_guest_access"."created_at"
    AND ("general_support_guest_access"."verified_at" IS NULL OR (isfinite("general_support_guest_access"."verified_at") AND "general_support_guest_access"."verified_at" >= "general_support_guest_access"."created_at"))
    AND ("general_support_guest_access"."expires_at" IS NULL OR (isfinite("general_support_guest_access"."expires_at") AND "general_support_guest_access"."expires_at" <= "general_support_guest_access"."verified_at" + interval '30 minutes'))
    AND ("general_support_guest_access"."closed_at" IS NULL OR (isfinite("general_support_guest_access"."closed_at") AND "general_support_guest_access"."closed_at" >= "general_support_guest_access"."created_at"
      AND ("general_support_guest_access"."verified_at" IS NULL OR "general_support_guest_access"."closed_at" >= "general_support_guest_access"."verified_at"))))
);

--> statement-breakpoint
CREATE TABLE "general_support_guest_challenge" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"access_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"recipient_email" text NOT NULL,
	"code_digest" text NOT NULL,
	"eligible" boolean NOT NULL,
	"request_id" uuid NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"verified_request_id" uuid,
	"verified_request_digest" text,
	"last_attempt_request_id" uuid,
	"last_attempt_digest" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "general_support_guest_attempts_ck" CHECK ("general_support_guest_challenge"."attempts" BETWEEN 0 AND 5 AND "general_support_guest_challenge"."generation" > 0),
	CONSTRAINT "general_support_guest_code_digest_ck" CHECK ("general_support_guest_challenge"."code_digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "general_support_guest_redemption_ck" CHECK (
    ("general_support_guest_challenge"."consumed_at" IS NULL AND "general_support_guest_challenge"."verified_request_id" IS NULL AND "general_support_guest_challenge"."verified_request_digest" IS NULL)
    OR ("general_support_guest_challenge"."consumed_at" IS NOT NULL AND "general_support_guest_challenge"."verified_request_id" IS NOT NULL
      AND "general_support_guest_challenge"."verified_request_digest" IS NOT NULL AND "general_support_guest_challenge"."verified_request_digest" ~ '^[a-f0-9]{64}$')),
	CONSTRAINT "general_support_guest_attempt_key_ck" CHECK (
    ("general_support_guest_challenge"."last_attempt_request_id" IS NULL AND "general_support_guest_challenge"."last_attempt_digest" IS NULL)
    OR ("general_support_guest_challenge"."last_attempt_request_id" IS NOT NULL AND "general_support_guest_challenge"."last_attempt_digest" IS NOT NULL
      AND "general_support_guest_challenge"."last_attempt_digest" ~ '^[a-f0-9]{64}$')),
	CONSTRAINT "general_support_guest_challenge_time_ck" CHECK (isfinite("general_support_guest_challenge"."created_at") AND isfinite("general_support_guest_challenge"."expires_at")
    AND "general_support_guest_challenge"."expires_at" > "general_support_guest_challenge"."created_at" AND "general_support_guest_challenge"."expires_at" <= "general_support_guest_challenge"."created_at" + interval '10 minutes'
    AND ("general_support_guest_challenge"."consumed_at" IS NULL OR (isfinite("general_support_guest_challenge"."consumed_at") AND "general_support_guest_challenge"."consumed_at" >= "general_support_guest_challenge"."created_at"))
    AND ("general_support_guest_challenge"."superseded_at" IS NULL OR (isfinite("general_support_guest_challenge"."superseded_at") AND "general_support_guest_challenge"."superseded_at" >= "general_support_guest_challenge"."created_at")))
);

--> statement-breakpoint
CREATE TABLE "general_support_guest_budget" (
	"key" text PRIMARY KEY NOT NULL,
	"window_started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "general_support_guest_budget_ck" CHECK ("general_support_guest_budget"."key" ~ '^[a-f0-9]{64}$' AND "general_support_guest_budget"."count" >= 0
  AND isfinite("general_support_guest_budget"."window_started_at"))
);

--> statement-breakpoint
CREATE TABLE "general_support_notification_preference" (
	"ticket_id" uuid PRIMARY KEY NOT NULL,
	"locale" text NOT NULL,
	CONSTRAINT "general_support_notification_locale_ck" CHECK ("general_support_notification_preference"."locale" IN ('en','sw'))
);

--> statement-breakpoint
ALTER TABLE "general_support_guest_challenge" ADD CONSTRAINT "general_support_guest_challenge_access_id_general_support_guest_access_id_fk" FOREIGN KEY ("access_id") REFERENCES "public"."general_support_guest_access"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "general_support_notification_preference" ADD CONSTRAINT "general_support_notification_preference_ticket_id_general_support_ticket_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."general_support_ticket"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "mail_delivery_source_uq" ON "mail_delivery" USING btree ("kind","source_id");
--> statement-breakpoint
CREATE INDEX "mail_delivery_review_ix" ON "mail_delivery" USING btree ("state","updated_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_guest_viewer_uq" ON "general_support_guest_access" USING btree ("viewer_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_guest_browser_uq" ON "general_support_guest_access" USING btree ("browser_digest") WHERE "general_support_guest_access"."state" <> 'closed';
--> statement-breakpoint
CREATE INDEX "general_support_guest_contact_ix" ON "general_support_guest_access" USING btree ("ticket_id","guest_id","email");
--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_guest_challenge_request_uq" ON "general_support_guest_challenge" USING btree ("access_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_guest_challenge_generation_uq" ON "general_support_guest_challenge" USING btree ("access_id","generation");

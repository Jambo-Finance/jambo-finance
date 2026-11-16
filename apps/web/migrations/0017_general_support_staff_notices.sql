CREATE TABLE "general_support_staff_notice" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"claim_id" uuid,
	"kind" text NOT NULL,
	"source_id" uuid NOT NULL,
	"recipient_user_id" text NOT NULL,
	"recipient_role" text NOT NULL,
	"staff_revision" integer NOT NULL,
	"membership_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "general_support_staff_notice_shape_ck" CHECK (
    ("general_support_staff_notice"."kind" IN ('claim-requested','claim-approved','claim-declined','claim-superseded')
      AND "general_support_staff_notice"."claim_id" IS NOT NULL AND "general_support_staff_notice"."claim_id" = "general_support_staff_notice"."source_id")
    OR ("general_support_staff_notice"."kind" IN ('assigned','requester-reply') AND "general_support_staff_notice"."claim_id" IS NULL)),
	CONSTRAINT "general_support_staff_notice_authority_ck" CHECK (
    "general_support_staff_notice"."recipient_role" IN ('admin','staff') AND "general_support_staff_notice"."staff_revision" > 0 AND "general_support_staff_notice"."membership_revision" > 0
    AND ("general_support_staff_notice"."recipient_role" <> 'admin' OR "general_support_staff_notice"."staff_revision" = "general_support_staff_notice"."membership_revision")
    AND ("general_support_staff_notice"."kind" <> 'claim-requested' OR "general_support_staff_notice"."recipient_role" = 'admin')
    AND ("general_support_staff_notice"."kind" NOT IN ('claim-approved','claim-declined','claim-superseded') OR "general_support_staff_notice"."recipient_role" = 'staff')),
	CONSTRAINT "general_support_staff_notice_time_ck" CHECK (isfinite("general_support_staff_notice"."created_at"))
);

--> statement-breakpoint
CREATE TABLE "staff_push_subscription" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"endpoint" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"locale" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "staff_push_subscription_endpoint_unique" UNIQUE("endpoint"),
	CONSTRAINT "staff_push_subscription_shape_ck" CHECK (
    "staff_push_subscription"."membership_revision" > 0 AND "staff_push_subscription"."locale" IN ('en','sw')
    AND length("staff_push_subscription"."session_id") BETWEEN 1 AND 256
    AND length("staff_push_subscription"."endpoint") BETWEEN 1 AND 2048
    AND "staff_push_subscription"."p256dh" ~ '^[A-Za-z0-9_-]{87}$'
    AND "staff_push_subscription"."auth" ~ '^[A-Za-z0-9_-]{22}$'
    AND isfinite("staff_push_subscription"."created_at"))
);

--> statement-breakpoint
CREATE TABLE "staff_notice_delivery" (
	"id" uuid PRIMARY KEY NOT NULL,
	"notice_id" uuid,
	"test_request_id" uuid,
	"channel" text NOT NULL,
	"subscription_id" uuid,
	"recipient_email" text,
	"locale" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"attempt_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "staff_notice_delivery_source_ck" CHECK (("staff_notice_delivery"."notice_id" IS NOT NULL AND "staff_notice_delivery"."test_request_id" IS NULL)
    OR ("staff_notice_delivery"."notice_id" IS NULL AND "staff_notice_delivery"."test_request_id" IS NOT NULL AND "staff_notice_delivery"."channel" = 'push')),
	CONSTRAINT "staff_notice_delivery_channel_ck" CHECK (("staff_notice_delivery"."channel" = 'email' AND "staff_notice_delivery"."subscription_id" IS NULL
    AND "staff_notice_delivery"."recipient_email" IS NOT NULL AND "staff_notice_delivery"."recipient_email" ~ '[^[:space:]]'
    AND "staff_notice_delivery"."recipient_email" !~ '[[:cntrl:]]' AND octet_length("staff_notice_delivery"."recipient_email") <= 320)
    OR ("staff_notice_delivery"."channel" = 'push' AND "staff_notice_delivery"."subscription_id" IS NOT NULL AND "staff_notice_delivery"."recipient_email" IS NULL)),
	CONSTRAINT "staff_notice_delivery_locale_ck" CHECK ("staff_notice_delivery"."locale" IN ('en','sw')),
	CONSTRAINT "staff_notice_delivery_attempts_ck" CHECK ("staff_notice_delivery"."attempts" BETWEEN 0 AND 3),
	CONSTRAINT "staff_notice_delivery_state_ck" CHECK (("staff_notice_delivery"."state" = 'sending' AND "staff_notice_delivery"."attempt_token" IS NOT NULL
    AND "staff_notice_delivery"."lease_expires_at" IS NOT NULL AND "staff_notice_delivery"."completed_at" IS NULL AND "staff_notice_delivery"."reason" IS NULL)
    OR ("staff_notice_delivery"."state" = 'pending' AND "staff_notice_delivery"."attempt_token" IS NULL AND "staff_notice_delivery"."lease_expires_at" IS NULL AND "staff_notice_delivery"."completed_at" IS NULL AND "staff_notice_delivery"."reason" IS NULL)
    OR ("staff_notice_delivery"."state" IN ('accepted','skipped','failed') AND "staff_notice_delivery"."attempt_token" IS NULL AND "staff_notice_delivery"."lease_expires_at" IS NULL
      AND "staff_notice_delivery"."completed_at" IS NOT NULL AND (("staff_notice_delivery"."state" = 'accepted' AND "staff_notice_delivery"."reason" IS NULL)
        OR ("staff_notice_delivery"."state" <> 'accepted' AND "staff_notice_delivery"."reason" IS NOT NULL))))
);

--> statement-breakpoint
ALTER TABLE "general_support_staff_notice" ADD CONSTRAINT "general_support_staff_notice_recipient_user_id_user_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "general_support_staff_notice" ADD CONSTRAINT "general_support_staff_notice_ticket_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."general_support_ticket"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "general_support_staff_notice" ADD CONSTRAINT "general_support_staff_notice_claim_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."general_support_claim_request"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "staff_push_subscription" ADD CONSTRAINT "staff_push_subscription_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_staff_notice_source_uq" ON "general_support_staff_notice" USING btree ("kind","source_id","recipient_user_id");
--> statement-breakpoint
CREATE INDEX "general_support_staff_notice_recipient_ix" ON "general_support_staff_notice" USING btree ("recipient_user_id","recipient_role","staff_revision","membership_revision","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "staff_push_subscription_user_ix" ON "staff_push_subscription" USING btree ("user_id","membership_revision");
--> statement-breakpoint
CREATE INDEX "staff_notice_delivery_test_recent_ix" ON "staff_notice_delivery" USING btree ("subscription_id","created_at") WHERE "staff_notice_delivery"."test_request_id" IS NOT NULL;

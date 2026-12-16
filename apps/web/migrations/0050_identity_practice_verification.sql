CREATE TABLE "identity_practice_verification_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"taxpayer_subject_id" uuid NOT NULL,
	"signer_grant_id" uuid NOT NULL,
	"actor_user_id" text NOT NULL,
	"session_hash" text NOT NULL,
	"binding_hash" text NOT NULL,
	"identity_input_revision" integer NOT NULL,
	"signer_grant_revision" integer NOT NULL,
	"approval_event_id" uuid NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"return_copy_version_id" uuid NOT NULL,
	"return_copy_sha256" text NOT NULL,
	"form_version_id" uuid NOT NULL,
	"form_sha256" text NOT NULL,
	"method" text NOT NULL,
	"kind" text NOT NULL,
	"attempt_id" uuid,
	"failure_number" integer,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "identity_practice_verification_scope_ck" CHECK ("identity_practice_verification_event"."method" = 'fictional-v1'
    AND "identity_practice_verification_event"."identity_input_revision" >= 0 AND "identity_practice_verification_event"."signer_grant_revision" > 0 AND "identity_practice_verification_event"."review_revision" > 0
    AND "identity_practice_verification_event"."session_hash" ~ '^[a-f0-9]{64}$' AND "identity_practice_verification_event"."binding_hash" ~ '^[a-f0-9]{64}$'
    AND "identity_practice_verification_event"."return_copy_sha256" ~ '^[a-f0-9]{64}$' AND "identity_practice_verification_event"."form_sha256" ~ '^[a-f0-9]{64}$'
    AND "identity_practice_verification_event"."return_copy_version_id" <> "identity_practice_verification_event"."form_version_id" AND isfinite("identity_practice_verification_event"."recorded_at")),
	CONSTRAINT "identity_practice_verification_kind_ck" CHECK ((
    ("identity_practice_verification_event"."kind" IN ('review-started','return-delivered','form-delivered','reviewed') AND "identity_practice_verification_event"."attempt_id" IS NULL)
    OR ("identity_practice_verification_event"."kind" IN ('attempt-started','passed','failed') AND "identity_practice_verification_event"."attempt_id" IS NOT NULL))
    AND ("identity_practice_verification_event"."kind" = 'attempt-started') = ("identity_practice_verification_event"."expires_at" IS NOT NULL)
    AND ("identity_practice_verification_event"."expires_at" IS NULL OR (isfinite("identity_practice_verification_event"."expires_at") AND "identity_practice_verification_event"."expires_at" > "identity_practice_verification_event"."recorded_at"
      AND "identity_practice_verification_event"."expires_at" <= "identity_practice_verification_event"."recorded_at" + interval '10 minutes'))
    AND ("identity_practice_verification_event"."kind" = 'failed') = ("identity_practice_verification_event"."failure_number" IS NOT NULL)
    AND ("identity_practice_verification_event"."failure_number" IS NULL OR "identity_practice_verification_event"."failure_number" BETWEEN 1 AND 3))
);
--> statement-breakpoint
ALTER TABLE "identity_practice_verification_event" ADD CONSTRAINT "identity_practice_verification_grant_fk" FOREIGN KEY ("signer_grant_id","tax_filing_case_id","taxpayer_subject_id","actor_user_id") REFERENCES "public"."identity_practice_signer_grant"("id","tax_filing_case_id","taxpayer_subject_id","actor_user_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "identity_practice_verification_binding_ix" ON "identity_practice_verification_event" USING btree ("binding_hash","recorded_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_practice_verification_review_uq" ON "identity_practice_verification_event" USING btree ("binding_hash","kind") WHERE "identity_practice_verification_event"."attempt_id" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_practice_verification_start_uq" ON "identity_practice_verification_event" USING btree ("attempt_id") WHERE "identity_practice_verification_event"."kind" = 'attempt-started';
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_practice_verification_result_uq" ON "identity_practice_verification_event" USING btree ("attempt_id") WHERE "identity_practice_verification_event"."kind" IN ('passed','failed');
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_practice_verification_failure_uq" ON "identity_practice_verification_event" USING btree ("tax_filing_case_id","taxpayer_subject_id","failure_number") WHERE "identity_practice_verification_event"."failure_number" IS NOT NULL;
--> statement-breakpoint
REVOKE ALL ON public.identity_practice_verification_event FROM PUBLIC;

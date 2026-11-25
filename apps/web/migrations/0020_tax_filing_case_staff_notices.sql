CREATE TABLE "tax_filing_case_staff_notice" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"message_id" uuid,
	"kind" text NOT NULL,
	"source_id" uuid NOT NULL,
	"recipient_user_id" text NOT NULL,
	"recipient_role" text NOT NULL,
	"staff_revision" integer NOT NULL,
	"membership_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "tax_filing_case_staff_notice_source_ck" CHECK (
    ("tax_filing_case_staff_notice"."kind" = 'assigned' AND "tax_filing_case_staff_notice"."source_id" = "tax_filing_case_staff_notice"."grant_id" AND "tax_filing_case_staff_notice"."message_id" IS NULL)
    OR ("tax_filing_case_staff_notice"."kind" = 'client-reply' AND "tax_filing_case_staff_notice"."source_id" = "tax_filing_case_staff_notice"."message_id" AND "tax_filing_case_staff_notice"."message_id" IS NOT NULL)),
	CONSTRAINT "tax_filing_case_staff_notice_authority_ck" CHECK (
    "tax_filing_case_staff_notice"."recipient_role" IN ('admin','staff') AND "tax_filing_case_staff_notice"."staff_revision" > 0 AND "tax_filing_case_staff_notice"."membership_revision" > 0),
	CONSTRAINT "tax_filing_case_staff_notice_time_ck" CHECK (isfinite("tax_filing_case_staff_notice"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "staff_notice_delivery" ADD COLUMN "notice_scope" text DEFAULT 'general-support' NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_filing_case_staff_notice" ADD CONSTRAINT "tax_filing_case_staff_notice_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_staff_notice" ADD CONSTRAINT "tax_filing_case_staff_notice_grant_id_tax_filing_case_support_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."tax_filing_case_support_grant"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_staff_notice" ADD CONSTRAINT "tax_filing_case_staff_notice_message_id_tax_filing_case_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."tax_filing_case_message"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_staff_notice" ADD CONSTRAINT "tax_filing_case_staff_notice_recipient_user_id_user_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tax_filing_case_staff_notice_source_uq" ON "tax_filing_case_staff_notice" USING btree ("kind","source_id","recipient_user_id");--> statement-breakpoint
CREATE INDEX "tax_filing_case_staff_notice_recipient_ix" ON "tax_filing_case_staff_notice" USING btree ("recipient_user_id","recipient_role","staff_revision","membership_revision","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "staff_notice_delivery" ADD CONSTRAINT "staff_notice_delivery_scope_ck" CHECK ("staff_notice_delivery"."notice_scope" IN ('general-support','tax-filing-case')
    AND ("staff_notice_delivery"."notice_scope" <> 'tax-filing-case' OR ("staff_notice_delivery"."notice_id" IS NOT NULL AND "staff_notice_delivery"."channel" = 'email')));

-- REVIEW DRAFT ONLY. Unregistered; not applied.
-- Requires the reviewed case baseline and separate restricted-role activation.
CREATE TABLE "tax_filing_case_notification_preference" (
	"tax_filing_case_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"locale" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "tax_filing_case_notification_preference_pk" PRIMARY KEY("tax_filing_case_id","user_id"),
	CONSTRAINT "tax_filing_case_notification_locale_ck" CHECK ("tax_filing_case_notification_preference"."locale" IN ('en','sw')),
	CONSTRAINT "tax_filing_case_notification_revision_ck" CHECK ("tax_filing_case_notification_preference"."membership_revision" > 0),
	CONSTRAINT "tax_filing_case_notification_time_ck" CHECK (isfinite("tax_filing_case_notification_preference"."updated_at"))
);
;
ALTER TABLE "tax_filing_case_notification_preference" ADD CONSTRAINT "tax_filing_case_notification_preference_client_fk" FOREIGN KEY ("tax_filing_case_id","user_id") REFERENCES "public"."tax_filing_case_client_access"("tax_filing_case_id","user_id") ON DELETE restrict ON UPDATE no action;;

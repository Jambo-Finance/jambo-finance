CREATE TABLE "tax_filing_case_guided_intake" (
	"tax_filing_case_id" uuid PRIMARY KEY NOT NULL,
	"guided_answers" jsonb,
	"document_receipts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "guided_intake_answers_ck" CHECK ("tax_filing_case_guided_intake"."guided_answers" IS NULL OR (
    jsonb_typeof("tax_filing_case_guided_intake"."guided_answers") = 'object' AND octet_length("tax_filing_case_guided_intake"."guided_answers"::text) <= 524288
  )),
	CONSTRAINT "guided_intake_receipts_ck" CHECK (jsonb_typeof("tax_filing_case_guided_intake"."document_receipts") = 'array'
    AND octet_length("tax_filing_case_guided_intake"."document_receipts"::text) <= 524288)
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_guided_intake_command" (
	"actor_user_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"guided_answers" jsonb,
	"document_receipts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "guided_intake_command_pk" PRIMARY KEY("actor_user_id","request_id"),
	CONSTRAINT "guided_intake_command_answers_ck" CHECK ("tax_filing_case_guided_intake_command"."guided_answers" IS NULL OR (
    jsonb_typeof("tax_filing_case_guided_intake_command"."guided_answers") = 'object' AND octet_length("tax_filing_case_guided_intake_command"."guided_answers"::text) <= 524288
  )),
	CONSTRAINT "guided_intake_command_receipts_ck" CHECK (jsonb_typeof("tax_filing_case_guided_intake_command"."document_receipts") = 'array'
    AND octet_length("tax_filing_case_guided_intake_command"."document_receipts"::text) <= 524288)
);
--> statement-breakpoint
ALTER TABLE "tax_filing_case_guided_intake" ADD CONSTRAINT "guided_intake_core_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_guided_intake_command" ADD CONSTRAINT "guided_intake_command_core_fk" FOREIGN KEY ("actor_user_id","request_id") REFERENCES "public"."tax_filing_case_intake_command"("actor_user_id","request_id") ON DELETE restrict ON UPDATE no action;

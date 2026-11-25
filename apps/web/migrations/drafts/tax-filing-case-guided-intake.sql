-- Local guided intake fixture only. This draft is outside registered migrations.
-- Storage allows 512 KiB for JSONB formatting; service transport remains capped at 256 KiB.
CREATE TABLE "tax_filing_case_guided_intake" (
	"tax_filing_case_id" uuid PRIMARY KEY NOT NULL,
	"guided_answers" jsonb,
	"document_receipts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "guided_intake_answers_ck" CHECK ("guided_answers" IS NULL OR (
    jsonb_typeof("guided_answers") = 'object' AND octet_length("guided_answers"::text) <= 524288
  )),
	CONSTRAINT "guided_intake_receipts_ck" CHECK (jsonb_typeof("document_receipts") = 'array'
    AND octet_length("document_receipts"::text) <= 524288)
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_guided_intake_command" (
	"actor_user_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"guided_answers" jsonb,
	"document_receipts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "guided_intake_command_pk" PRIMARY KEY("actor_user_id","request_id"),
	CONSTRAINT "guided_intake_command_answers_ck" CHECK ("guided_answers" IS NULL OR (
    jsonb_typeof("guided_answers") = 'object' AND octet_length("guided_answers"::text) <= 524288
  )),
	CONSTRAINT "guided_intake_command_receipts_ck" CHECK (jsonb_typeof("document_receipts") = 'array'
    AND octet_length("document_receipts"::text) <= 524288)
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_guided_intake_handoff" (
	"id" uuid PRIMARY KEY NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"review_token" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "guided_intake_handoff_revision_ck" CHECK ("revision" > 0),
	CONSTRAINT "guided_intake_handoff_session_ck" CHECK ("actor_session_id" ~ '[^[:space:]]'),
	CONSTRAINT "guided_intake_handoff_token_ck" CHECK ("review_token" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "guided_intake_handoff_snapshot_ck" CHECK (jsonb_typeof("snapshot") = 'object'
    AND octet_length("snapshot"::text) <= 524288),
	CONSTRAINT "guided_intake_handoff_time_ck" CHECK (isfinite("created_at"))
);
--> statement-breakpoint
ALTER TABLE "tax_filing_case_guided_intake" ADD CONSTRAINT "guided_intake_core_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_guided_intake_command" ADD CONSTRAINT "guided_intake_command_core_fk" FOREIGN KEY ("actor_user_id","request_id") REFERENCES "public"."tax_filing_case_intake_command"("actor_user_id","request_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_guided_intake_handoff" ADD CONSTRAINT "tax_filing_case_guided_intake_handoff_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_guided_intake_handoff" ADD CONSTRAINT "guided_intake_handoff_core_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "guided_intake_handoff_actor_request_uq" ON "tax_filing_case_guided_intake_handoff" USING btree ("actor_user_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "guided_intake_handoff_case_review_uq" ON "tax_filing_case_guided_intake_handoff" USING btree ("tax_filing_case_id","review_token");

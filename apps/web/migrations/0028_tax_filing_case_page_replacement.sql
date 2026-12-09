CREATE TABLE "tax_filing_case_intake_page_request" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"client_user_id" text NOT NULL,
	"source_id" text NOT NULL,
	"person" text NOT NULL,
	"form_number" integer NOT NULL,
	"part" text NOT NULL,
	"document_id" text NOT NULL,
	"predecessor_version_id" uuid NOT NULL,
	"expected_source_token" text NOT NULL,
	"requesting_user_id" text NOT NULL,
	"requesting_session_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"assignment_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"instruction" text NOT NULL,
	"command_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"interrupted_workflow_state" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_page_request_scope_ck" CHECK ("tax_filing_case_intake_page_request"."person" = 'primary' AND "tax_filing_case_intake_page_request"."form_number" BETWEEN 1 AND 100
    AND "tax_filing_case_intake_page_request"."membership_revision" > 0 AND "tax_filing_case_intake_page_request"."interrupted_workflow_state" = 'PREP_IN_PROGRESS'
    AND octet_length("tax_filing_case_intake_page_request"."source_id") BETWEEN 1 AND 256 AND "tax_filing_case_intake_page_request"."source_id" ~ '[^[:space:]]'
    AND octet_length("tax_filing_case_intake_page_request"."document_id") BETWEEN 1 AND 256 AND "tax_filing_case_intake_page_request"."document_id" !~ '[[:cntrl:][:space:]]'
    AND ("tax_filing_case_intake_page_request"."part" = 'whole' OR "tax_filing_case_intake_page_request"."part" ~ '^page-([1-9]|1[0-9]|20)$')),
	CONSTRAINT "intake_page_request_instruction_ck" CHECK (octet_length("tax_filing_case_intake_page_request"."instruction") BETWEEN 1 AND 1024
    AND "tax_filing_case_intake_page_request"."instruction" ~ '[^[:space:]]'),
	CONSTRAINT "intake_page_request_hash_ck" CHECK ("tax_filing_case_intake_page_request"."expected_source_token" ~ '^[0-9a-f]{64}$'
    AND "tax_filing_case_intake_page_request"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_page_request_actor_ck" CHECK (octet_length("tax_filing_case_intake_page_request"."requesting_session_id") BETWEEN 1 AND 256
    AND "tax_filing_case_intake_page_request"."requesting_session_id" ~ '[^[:space:]]'),
	CONSTRAINT "intake_page_request_time_ck" CHECK (isfinite("tax_filing_case_intake_page_request"."requested_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_intake_page_response" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"replacement_request_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"replacement_version_id" uuid NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"command_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"handoff_id" uuid,
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_page_response_kind_ck" CHECK (("tax_filing_case_intake_page_response"."kind" = 'upload' AND "tax_filing_case_intake_page_response"."handoff_id" IS NULL)
    OR ("tax_filing_case_intake_page_response"."kind" = 'send' AND "tax_filing_case_intake_page_response"."handoff_id" IS NOT NULL)),
	CONSTRAINT "intake_page_response_hash_ck" CHECK ("tax_filing_case_intake_page_response"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_page_response_actor_ck" CHECK (octet_length("tax_filing_case_intake_page_response"."actor_session_id") BETWEEN 1 AND 256
    AND "tax_filing_case_intake_page_response"."actor_session_id" ~ '[^[:space:]]'),
	CONSTRAINT "intake_page_response_time_ck" CHECK (isfinite("tax_filing_case_intake_page_response"."occurred_at"))
);
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review_grant" ADD COLUMN "can_request_replacement" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_request" ADD CONSTRAINT "tax_filing_case_intake_page_request_client_user_id_user_id_fk" FOREIGN KEY ("client_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_request" ADD CONSTRAINT "tax_filing_case_intake_page_request_requesting_user_id_user_id_fk" FOREIGN KEY ("requesting_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_request" ADD CONSTRAINT "intake_page_request_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_request" ADD CONSTRAINT "intake_page_request_submission_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_request" ADD CONSTRAINT "intake_page_request_assignment_fk" FOREIGN KEY ("tax_filing_case_id","assignment_id") REFERENCES "public"."tax_filing_preparation_pickup"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_request" ADD CONSTRAINT "intake_page_request_grant_fk" FOREIGN KEY ("grant_id","tax_filing_case_id","requesting_user_id","membership_revision","person","source_id","form_number") REFERENCES "public"."tax_filing_preparation_fact_review_grant"("id","case_id","reviewer_user_id","membership_revision","person","source_id","form_number") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_request" ADD CONSTRAINT "intake_page_request_document_fk" FOREIGN KEY ("tax_filing_case_id","document_id","predecessor_version_id") REFERENCES "public"."tax_filing_case_document_version"("tax_filing_case_id","document_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_response" ADD CONSTRAINT "tax_filing_case_intake_page_response_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_page_request_case_id_uq" ON "tax_filing_case_intake_page_request" USING btree ("tax_filing_case_id","id");
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_response" ADD CONSTRAINT "intake_page_response_request_fk" FOREIGN KEY ("tax_filing_case_id","replacement_request_id") REFERENCES "public"."tax_filing_case_intake_page_request"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_response" ADD CONSTRAINT "intake_page_response_document_fk" FOREIGN KEY ("tax_filing_case_id","replacement_version_id") REFERENCES "public"."tax_filing_case_document_version"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_page_response" ADD CONSTRAINT "intake_page_response_handoff_fk" FOREIGN KEY ("handoff_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_page_request_actor_command_uq" ON "tax_filing_case_intake_page_request" USING btree ("requesting_user_id","command_id");
--> statement-breakpoint
CREATE INDEX "intake_page_request_case_time_ix" ON "tax_filing_case_intake_page_request" USING btree ("tax_filing_case_id","requested_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_page_response_request_kind_uq" ON "tax_filing_case_intake_page_response" USING btree ("replacement_request_id","kind");
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_page_response_handoff_uq" ON "tax_filing_case_intake_page_response" USING btree ("handoff_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_page_response_actor_command_uq" ON "tax_filing_case_intake_page_response" USING btree ("actor_user_id","command_id");
--> statement-breakpoint
CREATE INDEX "intake_page_response_case_time_ix" ON "tax_filing_case_intake_page_response" USING btree ("tax_filing_case_id","occurred_at","id");

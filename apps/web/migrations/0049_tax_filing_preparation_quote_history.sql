CREATE TABLE "tax_filing_preparation_quote_event" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"assignment_id" uuid NOT NULL,
	"completeness_request_id" uuid NOT NULL,
	"proposer_user_id" text NOT NULL,
	"payer_user_id" text NOT NULL,
	"payer_access_revision" integer NOT NULL,
	"revision" integer NOT NULL,
	"kind" text NOT NULL,
	"previous_id" uuid,
	"previous_kind" text,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"authority_revision" integer NOT NULL,
	"request_id" uuid NOT NULL,
	"command_sha256" text NOT NULL,
	"amount_cents" bigint,
	"currency" text,
	"terms_id" uuid,
	"terms_text" text,
	"terms_sha256" text,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"completeness_operation" text DEFAULT 'confirmCompleteness' NOT NULL,
	CONSTRAINT "preparation_quote_receipt_ck" CHECK (
    "tax_filing_preparation_quote_event"."completeness_operation" = 'confirmCompleteness' AND "tax_filing_preparation_quote_event"."revision" > 0
    AND "tax_filing_preparation_quote_event"."authority_revision" > 0 AND "tax_filing_preparation_quote_event"."payer_access_revision" > 0
    AND "tax_filing_preparation_quote_event"."proposer_user_id" <> "tax_filing_preparation_quote_event"."payer_user_id" AND isfinite("tax_filing_preparation_quote_event"."recorded_at")
    AND octet_length("tax_filing_preparation_quote_event"."actor_session_id") BETWEEN 1 AND 256 AND "tax_filing_preparation_quote_event"."actor_session_id" ~ '[^[:space:]]'
    AND "tax_filing_preparation_quote_event"."command_sha256" COLLATE "C" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "preparation_quote_chain_ck" CHECK (
    CASE "tax_filing_preparation_quote_event"."kind"
      WHEN 'proposal' THEN "tax_filing_preparation_quote_event"."previous_id" IS NULL AND "tax_filing_preparation_quote_event"."previous_kind" IS NULL AND "tax_filing_preparation_quote_event"."actor_user_id" = "tax_filing_preparation_quote_event"."proposer_user_id"
      WHEN 'approval' THEN "tax_filing_preparation_quote_event"."previous_id" IS NOT NULL AND "tax_filing_preparation_quote_event"."previous_kind" IS NOT DISTINCT FROM 'proposal'
        AND "tax_filing_preparation_quote_event"."actor_user_id" NOT IN ("tax_filing_preparation_quote_event"."proposer_user_id", "tax_filing_preparation_quote_event"."payer_user_id")
      WHEN 'acceptance' THEN "tax_filing_preparation_quote_event"."previous_id" IS NOT NULL AND "tax_filing_preparation_quote_event"."previous_kind" IS NOT DISTINCT FROM 'approval'
        AND "tax_filing_preparation_quote_event"."actor_user_id" = "tax_filing_preparation_quote_event"."payer_user_id" AND "tax_filing_preparation_quote_event"."authority_revision" = "tax_filing_preparation_quote_event"."payer_access_revision"
      ELSE FALSE
    END),
	CONSTRAINT "preparation_quote_terms_ck" CHECK (
    CASE WHEN "tax_filing_preparation_quote_event"."kind" = 'proposal' THEN
      "tax_filing_preparation_quote_event"."amount_cents" IS NOT NULL AND "tax_filing_preparation_quote_event"."amount_cents" BETWEEN 1 AND 9007199254740991
      AND "tax_filing_preparation_quote_event"."currency" IS NOT DISTINCT FROM 'USD' AND "tax_filing_preparation_quote_event"."terms_id" IS NOT NULL
      AND "tax_filing_preparation_quote_event"."terms_text" IS NOT NULL AND "tax_filing_preparation_quote_event"."terms_text" ~ '[^[:space:]]'
      AND "tax_filing_preparation_quote_event"."terms_sha256" IS NOT NULL AND "tax_filing_preparation_quote_event"."terms_sha256" = encode(sha256(convert_to("tax_filing_preparation_quote_event"."terms_text", 'UTF8')), 'hex')
    ELSE "tax_filing_preparation_quote_event"."amount_cents" IS NULL AND "tax_filing_preparation_quote_event"."currency" IS NULL AND "tax_filing_preparation_quote_event"."terms_id" IS NULL
      AND "tax_filing_preparation_quote_event"."terms_text" IS NULL AND "tax_filing_preparation_quote_event"."terms_sha256" IS NULL
    END)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_quote_request_uq" ON "tax_filing_preparation_quote_event" USING btree ("actor_user_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_quote_revision_uq" ON "tax_filing_preparation_quote_event" USING btree ("case_id","revision","kind");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_quote_scope_uq" ON "tax_filing_preparation_quote_event" USING btree ("id","kind","case_id","revision","assignment_id","submission_id","proposer_user_id","completeness_request_id","payer_user_id","payer_access_revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "guided_intake_handoff_case_id_uq" ON "tax_filing_case_guided_intake_handoff" USING btree ("tax_filing_case_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_action_receipt_uq" ON "tax_filing_preparation_action" USING btree ("pickup_id","operation","input_id","actor_user_id","request_id");
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" ADD CONSTRAINT "tax_filing_preparation_quote_event_payer_user_id_user_id_fk" FOREIGN KEY ("payer_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" ADD CONSTRAINT "tax_filing_preparation_quote_event_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" ADD CONSTRAINT "preparation_quote_submission_fk" FOREIGN KEY ("case_id","submission_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" ADD CONSTRAINT "preparation_quote_assignment_fk" FOREIGN KEY ("case_id","assignment_id") REFERENCES "public"."tax_filing_preparation_pickup"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" ADD CONSTRAINT "preparation_quote_completeness_fk" FOREIGN KEY ("assignment_id","completeness_operation","submission_id","proposer_user_id","completeness_request_id") REFERENCES "public"."tax_filing_preparation_action"("pickup_id","operation","input_id","actor_user_id","request_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" ADD CONSTRAINT "preparation_quote_previous_fk" FOREIGN KEY ("previous_id","previous_kind","case_id","revision","assignment_id","submission_id","proposer_user_id","completeness_request_id","payer_user_id","payer_access_revision") REFERENCES "public"."tax_filing_preparation_quote_event"("id","kind","case_id","revision","assignment_id","submission_id","proposer_user_id","completeness_request_id","payer_user_id","payer_access_revision") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON TABLE "tax_filing_preparation_quote_event" FROM PUBLIC;

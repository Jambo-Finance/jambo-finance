CREATE TABLE "tax_filing_case_file_request" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"assignment_id" uuid NOT NULL,
	"staff_user_id" text NOT NULL,
	"staff_session_id" text NOT NULL,
	"staff_membership_revision" integer NOT NULL,
	"client_user_id" text NOT NULL,
	"client_access_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "case_file_request_authority_ck" CHECK ("tax_filing_case_file_request"."staff_user_id" <> "tax_filing_case_file_request"."client_user_id"
    AND "tax_filing_case_file_request"."staff_membership_revision" > 0 AND "tax_filing_case_file_request"."client_access_revision" > 0
    AND "tax_filing_case_file_request"."staff_session_id" ~ '[^[:space:]]' AND isfinite("tax_filing_case_file_request"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_file_request_slot" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"tag" text NOT NULL,
	"allowed_content_types" text[] NOT NULL,
	"version_id" uuid,
	CONSTRAINT "case_file_slot_position_ck" CHECK ("tax_filing_case_file_request_slot"."position" BETWEEN 1 AND 4),
	CONSTRAINT "case_file_slot_tag_ck" CHECK ("tax_filing_case_file_request_slot"."tag" IN ('business-income', 'business-expenses', 'supporting-document')),
	CONSTRAINT "case_file_slot_types_ck" CHECK (cardinality("tax_filing_case_file_request_slot"."allowed_content_types") BETWEEN 1 AND 3
    AND array_position("tax_filing_case_file_request_slot"."allowed_content_types", NULL) IS NULL
    AND "tax_filing_case_file_request_slot"."allowed_content_types" <@ ARRAY['application/pdf', 'image/jpeg', 'image/png']::text[])
);
--> statement-breakpoint
CREATE UNIQUE INDEX "case_file_request_case_uq" ON "tax_filing_case_file_request" USING btree ("tax_filing_case_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "case_file_request_case_id_uq" ON "tax_filing_case_file_request" USING btree ("tax_filing_case_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "case_file_slot_position_uq" ON "tax_filing_case_file_request_slot" USING btree ("request_id","position");
--> statement-breakpoint
CREATE UNIQUE INDEX "case_file_slot_version_uq" ON "tax_filing_case_file_request_slot" USING btree ("version_id");
--> statement-breakpoint
ALTER TABLE "tax_filing_case_file_request" ADD CONSTRAINT "case_file_request_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_file_request" ADD CONSTRAINT "case_file_request_send_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_file_request" ADD CONSTRAINT "case_file_request_assignment_fk" FOREIGN KEY ("tax_filing_case_id","assignment_id") REFERENCES "public"."tax_filing_preparation_pickup"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_file_request" ADD CONSTRAINT "case_file_request_staff_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_file_request" ADD CONSTRAINT "case_file_request_client_fk" FOREIGN KEY ("client_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_file_request_slot" ADD CONSTRAINT "case_file_slot_request_fk" FOREIGN KEY ("tax_filing_case_id","request_id") REFERENCES "public"."tax_filing_case_file_request"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_file_request_slot" ADD CONSTRAINT "case_file_slot_version_fk" FOREIGN KEY ("tax_filing_case_id","version_id") REFERENCES "public"."tax_filing_case_document_version"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_file_request,
  public.tax_filing_case_file_request_slot FROM PUBLIC;

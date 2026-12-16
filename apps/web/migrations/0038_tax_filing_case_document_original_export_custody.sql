CREATE TABLE "tax_filing_case_document_original_export_custody" (
	"tax_filing_case_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"retained" boolean DEFAULT false NOT NULL,
	"hold_blocks_export" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"changed_by_user_id" text NOT NULL,
	"reason" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "document_export_custody_pk" PRIMARY KEY("tax_filing_case_id","version_id"),
	CONSTRAINT "document_export_custody_revision_ck" CHECK ("tax_filing_case_document_original_export_custody"."revision" > 0),
	CONSTRAINT "document_export_custody_reason_ck" CHECK (octet_length("tax_filing_case_document_original_export_custody"."reason") BETWEEN 1 AND 1024
    AND "tax_filing_case_document_original_export_custody"."reason" ~ '[^[:space:]]'),
	CONSTRAINT "document_export_custody_time_ck" CHECK (isfinite("tax_filing_case_document_original_export_custody"."changed_at"))
);
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_original_export_custody" ADD CONSTRAINT "document_export_custody_version_fk" FOREIGN KEY ("tax_filing_case_id","version_id") REFERENCES "public"."tax_filing_case_document_version"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_original_export_custody" ADD CONSTRAINT "document_export_custody_actor_fk" FOREIGN KEY ("changed_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_document_original_export_custody FROM PUBLIC;

CREATE TABLE "tax_filing_case_document_original_export_authorization" (
	"id" uuid PRIMARY KEY NOT NULL,
	"grant_id" uuid NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"purpose" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"reason" text NOT NULL,
	"source_sha256" text NOT NULL,
	"authorized_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "document_export_auth_session_ck" CHECK (octet_length("tax_filing_case_document_original_export_authorization"."actor_session_id") BETWEEN 1 AND 256
    AND "tax_filing_case_document_original_export_authorization"."actor_session_id" ~ '[^[:space:]]'),
	CONSTRAINT "document_export_auth_reason_ck" CHECK (octet_length("tax_filing_case_document_original_export_authorization"."reason") BETWEEN 1 AND 1024
    AND "tax_filing_case_document_original_export_authorization"."reason" ~ '[^[:space:]]'),
	CONSTRAINT "document_export_auth_hash_ck" CHECK ("tax_filing_case_document_original_export_authorization"."source_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "document_export_auth_time_ck" CHECK (isfinite("tax_filing_case_document_original_export_authorization"."authorized_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_document_original_export_grant" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"purpose" text NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"revocation_reason" text,
	CONSTRAINT "document_export_grant_member_ck" CHECK ("tax_filing_case_document_original_export_grant"."membership_revision" > 0),
	CONSTRAINT "document_export_grant_purpose_ck" CHECK (octet_length("tax_filing_case_document_original_export_grant"."purpose") BETWEEN 1 AND 80
    AND "tax_filing_case_document_original_export_grant"."purpose" ~ '[^[:space:]]'),
	CONSTRAINT "document_export_grant_actor_ck" CHECK ("tax_filing_case_document_original_export_grant"."granted_by_user_id" <> "tax_filing_case_document_original_export_grant"."user_id"),
	CONSTRAINT "document_export_grant_time_ck" CHECK (isfinite("tax_filing_case_document_original_export_grant"."granted_at") AND isfinite("tax_filing_case_document_original_export_grant"."expires_at")
    AND "tax_filing_case_document_original_export_grant"."expires_at" > "tax_filing_case_document_original_export_grant"."granted_at"),
	CONSTRAINT "document_export_grant_revoke_ck" CHECK ((
    "tax_filing_case_document_original_export_grant"."revoked_at" IS NULL AND "tax_filing_case_document_original_export_grant"."revoked_by_user_id" IS NULL AND "tax_filing_case_document_original_export_grant"."revocation_reason" IS NULL
  ) OR (
    "tax_filing_case_document_original_export_grant"."revoked_at" IS NOT NULL AND "tax_filing_case_document_original_export_grant"."revoked_by_user_id" IS NOT NULL AND "tax_filing_case_document_original_export_grant"."revocation_reason" IS NOT NULL
    AND isfinite("tax_filing_case_document_original_export_grant"."revoked_at") AND "tax_filing_case_document_original_export_grant"."revoked_at" >= "tax_filing_case_document_original_export_grant"."granted_at"
    AND octet_length("tax_filing_case_document_original_export_grant"."revocation_reason") BETWEEN 1 AND 1024 AND "tax_filing_case_document_original_export_grant"."revocation_reason" ~ '[^[:space:]]'
  ))
);
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_original_export_grant" ADD CONSTRAINT "document_export_grant_user_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_original_export_grant" ADD CONSTRAINT "document_export_grant_issuer_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_original_export_grant" ADD CONSTRAINT "document_export_grant_revoker_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_original_export_grant" ADD CONSTRAINT "document_export_grant_version_fk" FOREIGN KEY ("tax_filing_case_id","version_id") REFERENCES "public"."tax_filing_case_document_version"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "document_export_auth_grant_ix" ON "tax_filing_case_document_original_export_authorization" USING btree ("grant_id","authorized_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "document_export_grant_exact_uq" ON "tax_filing_case_document_original_export_grant" USING btree ("id","tax_filing_case_id","version_id","user_id","membership_revision","purpose");
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_original_export_authorization" ADD CONSTRAINT "document_export_auth_grant_fk" FOREIGN KEY ("grant_id","tax_filing_case_id","version_id","user_id","membership_revision","purpose") REFERENCES "public"."tax_filing_case_document_original_export_grant"("id","tax_filing_case_id","version_id","user_id","membership_revision","purpose") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "document_export_grant_open_uq" ON "tax_filing_case_document_original_export_grant" USING btree ("tax_filing_case_id","version_id","user_id","purpose") WHERE "tax_filing_case_document_original_export_grant"."revoked_at" IS NULL;
--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_document_original_export_grant,
  public.tax_filing_case_document_original_export_authorization FROM PUBLIC;

CREATE TABLE "identity_practice_signer_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"taxpayer_subject_id" uuid NOT NULL,
	"actor_user_id" text NOT NULL,
	"return_version_id" uuid NOT NULL,
	"authorization_document_version_id" uuid NOT NULL,
	"identity_input_revision" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"jurisdiction" text DEFAULT 'federal' NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "identity_practice_signer_grant_scope_uq" UNIQUE("id","tax_filing_case_id","taxpayer_subject_id","actor_user_id"),
	CONSTRAINT "identity_practice_signer_grant_revision_ck" CHECK ("identity_practice_signer_grant"."identity_input_revision" >= 0 AND "identity_practice_signer_grant"."revision" >= 1),
	CONSTRAINT "identity_practice_signer_grant_jurisdiction_ck" CHECK ("identity_practice_signer_grant"."jurisdiction" = 'federal'),
	CONSTRAINT "identity_practice_signer_grant_time_ck" CHECK (isfinite("identity_practice_signer_grant"."granted_at")
    AND ("identity_practice_signer_grant"."revoked_at" IS NULL OR (isfinite("identity_practice_signer_grant"."revoked_at") AND "identity_practice_signer_grant"."revoked_at" >= "identity_practice_signer_grant"."granted_at")))
);
--> statement-breakpoint
CREATE TABLE "identity_practice_authorization" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"tax_year" integer NOT NULL,
	"taxpayer_subject_id" uuid NOT NULL,
	"signer_grant_id" uuid NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"first_request_id" uuid NOT NULL,
	"binding_hash" text NOT NULL,
	"expected" jsonb NOT NULL,
	"kind" text DEFAULT 'practice-only' NOT NULL,
	"identity_proofing" text DEFAULT 'not-performed' NOT NULL,
	"signature" text DEFAULT 'not-created' NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_practice_authorization_binding_uq" UNIQUE("tax_filing_case_id","taxpayer_subject_id","binding_hash"),
	CONSTRAINT "identity_practice_authorization_actor_uq" UNIQUE("id","actor_user_id"),
	CONSTRAINT "identity_practice_authorization_first_request_uq" UNIQUE("actor_user_id","first_request_id"),
	CONSTRAINT "identity_practice_authorization_year_ck" CHECK ("identity_practice_authorization"."tax_year" BETWEEN 1900 AND 9999),
	CONSTRAINT "identity_practice_authorization_hash_ck" CHECK ("identity_practice_authorization"."binding_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "identity_practice_authorization_session_ck" CHECK (octet_length("identity_practice_authorization"."actor_session_id") BETWEEN 1 AND 512
    AND "identity_practice_authorization"."actor_session_id" ~ '^[!-~]+$'),
	CONSTRAINT "identity_practice_authorization_kind_ck" CHECK ("identity_practice_authorization"."kind" = 'practice-only'
    AND "identity_practice_authorization"."identity_proofing" = 'not-performed' AND "identity_practice_authorization"."signature" = 'not-created'),
	CONSTRAINT "identity_practice_authorization_expected_ck" CHECK (jsonb_typeof("identity_practice_authorization"."expected") = 'object'
    AND octet_length("identity_practice_authorization"."expected"::text) <= 524288
    AND "identity_practice_authorization"."expected" ?& ARRAY['taxFilingCaseId', 'taxYear', 'returnVersionId', 'returnRevision',
      'reviewRevision', 'approvalEventId', 'source', 'returnCopy', 'form8879', 'taxpayerSubjectId',
      'signerGrantId', 'signerGrantRevision', 'identityInputRevision', 'identitySubjectRevision', 'jurisdiction']
    AND ("identity_practice_authorization"."expected"->>'taxFilingCaseId' = "identity_practice_authorization"."tax_filing_case_id"::text
      AND "identity_practice_authorization"."expected"->>'taxYear' = "identity_practice_authorization"."tax_year"::text
      AND "identity_practice_authorization"."expected"->>'taxpayerSubjectId' = "identity_practice_authorization"."taxpayer_subject_id"::text
      AND "identity_practice_authorization"."expected"->>'signerGrantId' = "identity_practice_authorization"."signer_grant_id"::text
      AND "identity_practice_authorization"."expected"->>'jurisdiction' = 'federal'
      AND jsonb_typeof("identity_practice_authorization"."expected"->'source') = 'object'
      AND jsonb_typeof("identity_practice_authorization"."expected"->'returnCopy') = 'object'
      AND jsonb_typeof("identity_practice_authorization"."expected"->'form8879') = 'object') IS TRUE),
	CONSTRAINT "identity_practice_authorization_time_ck" CHECK (isfinite("identity_practice_authorization"."confirmed_at"))
);
--> statement-breakpoint
CREATE TABLE "identity_practice_authorization_command" (
	"actor_user_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"authorization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_practice_authorization_command_pk" PRIMARY KEY("actor_user_id","request_id"),
	CONSTRAINT "identity_practice_authorization_command_hash_ck" CHECK ("identity_practice_authorization_command"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "identity_practice_authorization_command_time_ck" CHECK (isfinite("identity_practice_authorization_command"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "identity_practice_signer_grant" ADD CONSTRAINT "identity_practice_signer_grant_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_signer_grant" ADD CONSTRAINT "identity_practice_signer_grant_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_signer_grant" ADD CONSTRAINT "identity_practice_signer_grant_subject_fk" FOREIGN KEY ("taxpayer_subject_id","tax_filing_case_id") REFERENCES "public"."identity_review_subject"("id","tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_authorization" ADD CONSTRAINT "identity_practice_authorization_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_authorization" ADD CONSTRAINT "identity_practice_authorization_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_authorization" ADD CONSTRAINT "identity_practice_authorization_subject_fk" FOREIGN KEY ("taxpayer_subject_id","tax_filing_case_id") REFERENCES "public"."identity_review_subject"("id","tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_authorization" ADD CONSTRAINT "identity_practice_authorization_grant_fk" FOREIGN KEY ("signer_grant_id","tax_filing_case_id","taxpayer_subject_id","actor_user_id") REFERENCES "public"."identity_practice_signer_grant"("id","tax_filing_case_id","taxpayer_subject_id","actor_user_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_authorization_command" ADD CONSTRAINT "identity_practice_authorization_command_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_authorization_command" ADD CONSTRAINT "identity_practice_authorization_command_receipt_fk" FOREIGN KEY ("authorization_id","actor_user_id") REFERENCES "public"."identity_practice_authorization"("id","actor_user_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "identity_practice_signer_grant_active_ix" ON "identity_practice_signer_grant" USING btree ("tax_filing_case_id","taxpayer_subject_id","actor_user_id") WHERE "identity_practice_signer_grant"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "identity_practice_authorization_subject_ix" ON "identity_practice_authorization" USING btree ("tax_filing_case_id","taxpayer_subject_id","confirmed_at","id");

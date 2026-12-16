CREATE TABLE "identity_practice_signing_action" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text DEFAULT 'practice-only' NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"approval_event_id" uuid NOT NULL,
	"prepared_package_id" uuid NOT NULL,
	"return_copy_version_id" uuid NOT NULL,
	"form_version_id" uuid NOT NULL,
	"binding_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"role" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"session_hash" text NOT NULL,
	"taxpayer_subject_id" uuid,
	"signer_grant_id" uuid,
	"verification_event_id" uuid,
	"request_id" uuid NOT NULL,
	CONSTRAINT "identity_practice_action_request_uq" UNIQUE("actor_user_id","request_id"),
	CONSTRAINT "identity_practice_action_role_uq" UNIQUE("binding_hash","role"),
	CONSTRAINT "identity_practice_action_actor_uq" UNIQUE("binding_hash","actor_user_id"),
	CONSTRAINT "identity_practice_action_subject_uq" UNIQUE("binding_hash","taxpayer_subject_id"),
	CONSTRAINT "identity_practice_action_verification_uq" UNIQUE("verification_event_id"),
	CONSTRAINT "identity_practice_action_package_uq" UNIQUE("id","role","binding_hash","tax_filing_case_id","return_version_id","review_revision","approval_event_id","prepared_package_id","return_copy_version_id","form_version_id"),
	CONSTRAINT "identity_practice_action_scope_ck" CHECK ("identity_practice_signing_action"."kind" = 'practice-only' AND "identity_practice_signing_action"."review_revision" > 0
    AND "identity_practice_signing_action"."return_copy_version_id" <> "identity_practice_signing_action"."form_version_id" AND isfinite("identity_practice_signing_action"."created_at")
    AND "identity_practice_signing_action"."binding_hash" ~ '^[a-f0-9]{64}$' AND "identity_practice_signing_action"."session_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "identity_practice_action_role_ck" CHECK (("identity_practice_signing_action"."role" IN ('primary','spouse')
    AND "identity_practice_signing_action"."taxpayer_subject_id" IS NOT NULL AND "identity_practice_signing_action"."signer_grant_id" IS NOT NULL AND "identity_practice_signing_action"."verification_event_id" IS NOT NULL)
    OR ("identity_practice_signing_action"."role" = 'ero' AND "identity_practice_signing_action"."taxpayer_subject_id" IS NULL AND "identity_practice_signing_action"."signer_grant_id" IS NULL AND "identity_practice_signing_action"."verification_event_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "identity_practice_completed_copy" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text DEFAULT 'practice-only' NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"approval_event_id" uuid NOT NULL,
	"prepared_package_id" uuid NOT NULL,
	"return_copy_version_id" uuid NOT NULL,
	"form_version_id" uuid NOT NULL,
	"binding_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"primary_action_id" uuid NOT NULL,
	"spouse_action_id" uuid NOT NULL,
	"ero_action_id" uuid NOT NULL,
	"primary_role" text GENERATED ALWAYS AS ('primary'::text) STORED NOT NULL,
	"spouse_role" text GENERATED ALWAYS AS ('spouse'::text) STORED NOT NULL,
	"ero_role" text GENERATED ALWAYS AS ('ero'::text) STORED NOT NULL,
	"pdf_sha256" text NOT NULL,
	"pdf_size_bytes" bigint NOT NULL,
	"audit_sha256" text NOT NULL,
	"audit_size_bytes" bigint NOT NULL,
	CONSTRAINT "identity_practice_completed_binding_uq" UNIQUE("binding_hash"),
	CONSTRAINT "identity_practice_completed_scope_ck" CHECK ("identity_practice_completed_copy"."kind" = 'practice-only' AND isfinite("identity_practice_completed_copy"."created_at")),
	CONSTRAINT "identity_practice_completed_files_ck" CHECK ("identity_practice_completed_copy"."pdf_sha256" ~ '^[a-f0-9]{64}$' AND "identity_practice_completed_copy"."audit_sha256" ~ '^[a-f0-9]{64}$'
    AND "identity_practice_completed_copy"."pdf_sha256" <> "identity_practice_completed_copy"."audit_sha256" AND "identity_practice_completed_copy"."pdf_size_bytes" BETWEEN 1 AND 9007199254740991
    AND "identity_practice_completed_copy"."audit_size_bytes" BETWEEN 1 AND 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "identity_practice_signing_action" ADD CONSTRAINT "identity_practice_action_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_signing_action" ADD CONSTRAINT "identity_practice_action_user_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_signing_action" ADD CONSTRAINT "identity_practice_action_grant_fk" FOREIGN KEY ("signer_grant_id","tax_filing_case_id","taxpayer_subject_id","actor_user_id") REFERENCES "public"."identity_practice_signer_grant"("id","tax_filing_case_id","taxpayer_subject_id","actor_user_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_signing_action" ADD CONSTRAINT "identity_practice_action_verification_fk" FOREIGN KEY ("verification_event_id") REFERENCES "public"."identity_practice_verification_event"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_completed_copy" ADD CONSTRAINT "identity_practice_completed_primary_fk" FOREIGN KEY ("primary_action_id","primary_role","binding_hash","tax_filing_case_id","return_version_id","review_revision","approval_event_id","prepared_package_id","return_copy_version_id","form_version_id") REFERENCES "public"."identity_practice_signing_action"("id","role","binding_hash","tax_filing_case_id","return_version_id","review_revision","approval_event_id","prepared_package_id","return_copy_version_id","form_version_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_completed_copy" ADD CONSTRAINT "identity_practice_completed_spouse_fk" FOREIGN KEY ("spouse_action_id","spouse_role","binding_hash","tax_filing_case_id","return_version_id","review_revision","approval_event_id","prepared_package_id","return_copy_version_id","form_version_id") REFERENCES "public"."identity_practice_signing_action"("id","role","binding_hash","tax_filing_case_id","return_version_id","review_revision","approval_event_id","prepared_package_id","return_copy_version_id","form_version_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_practice_completed_copy" ADD CONSTRAINT "identity_practice_completed_ero_fk" FOREIGN KEY ("ero_action_id","ero_role","binding_hash","tax_filing_case_id","return_version_id","review_revision","approval_event_id","prepared_package_id","return_copy_version_id","form_version_id") REFERENCES "public"."identity_practice_signing_action"("id","role","binding_hash","tax_filing_case_id","return_version_id","review_revision","approval_event_id","prepared_package_id","return_copy_version_id","form_version_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON public.identity_practice_signing_action FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON public.identity_practice_completed_copy FROM PUBLIC;

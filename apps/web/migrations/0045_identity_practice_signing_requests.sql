CREATE TABLE "identity_practice_signing_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"taxpayer_subject_id" uuid NOT NULL,
	"signer_grant_id" uuid NOT NULL,
	"recipient_user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"locale" text NOT NULL,
	"recipient_email_hash" text NOT NULL,
	"binding_key" text NOT NULL,
	"expected" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_practice_signing_request_binding_uq" UNIQUE("binding_key"),
	CONSTRAINT "identity_practice_signing_request_binding_ck" CHECK ("identity_practice_signing_request"."binding_key" ~ '^[0-9a-f]{64}$'
    AND "identity_practice_signing_request"."recipient_email_hash" ~ '^[a-f0-9]{64}$'
    AND "identity_practice_signing_request"."membership_revision" > 0 AND "identity_practice_signing_request"."locale" IN ('en', 'sw') AND isfinite("identity_practice_signing_request"."recorded_at")),
	CONSTRAINT "identity_practice_signing_request_expected_ck" CHECK ((jsonb_typeof("identity_practice_signing_request"."expected") = 'object'
    AND octet_length("identity_practice_signing_request"."expected"::text) <= 524288 AND "identity_practice_signing_request"."expected"->>'taxFilingCaseId' = "identity_practice_signing_request"."tax_filing_case_id"::text
    AND "identity_practice_signing_request"."expected"->>'taxpayerSubjectId' = "identity_practice_signing_request"."taxpayer_subject_id"::text
    AND "identity_practice_signing_request"."expected"->>'signerGrantId' = "identity_practice_signing_request"."signer_grant_id"::text AND "identity_practice_signing_request"."expected"->>'jurisdiction' = 'federal') IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "identity_practice_signing_request" ADD CONSTRAINT "identity_practice_signing_request_grant_fk" FOREIGN KEY ("signer_grant_id","tax_filing_case_id","taxpayer_subject_id","recipient_user_id") REFERENCES "public"."identity_practice_signer_grant"("id","tax_filing_case_id","taxpayer_subject_id","actor_user_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON public.identity_practice_signing_request FROM PUBLIC;

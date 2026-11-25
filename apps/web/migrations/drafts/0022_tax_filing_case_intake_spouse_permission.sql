-- UNREGISTERED 0022 candidate. No journal, database or grants were changed.
CREATE TABLE "tax_filing_case_intake_spouse_permission" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"spouse_person_id" uuid NOT NULL,
	"grantee_user_id" text NOT NULL,
	"person_binding_hash" text NOT NULL,
	"decision" text NOT NULL,
	"sequence" integer NOT NULL,
	"previous_id" uuid,
	"intake_revision" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"mode" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_spouse_permission_chain_id_uq" UNIQUE("tax_filing_case_id","spouse_person_id","grantee_user_id","id"),
	CONSTRAINT "intake_spouse_permission_sequence_uq" UNIQUE("tax_filing_case_id","spouse_person_id","grantee_user_id","sequence"),
	CONSTRAINT "intake_spouse_permission_request_uq" UNIQUE("actor_user_id","request_id"),
	CONSTRAINT "intake_spouse_permission_hash_ck" CHECK ("tax_filing_case_intake_spouse_permission"."person_binding_hash" ~ '^[0-9a-f]{64}$'
    AND "tax_filing_case_intake_spouse_permission"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_spouse_permission_decision_ck" CHECK ("tax_filing_case_intake_spouse_permission"."decision" IN ('grant','revoke') AND "tax_filing_case_intake_spouse_permission"."mode" = 'mock-development'),
	CONSTRAINT "intake_spouse_permission_revision_ck" CHECK ("tax_filing_case_intake_spouse_permission"."sequence" > 0 AND "tax_filing_case_intake_spouse_permission"."intake_revision" > 0),
	CONSTRAINT "intake_spouse_permission_previous_ck" CHECK (("tax_filing_case_intake_spouse_permission"."sequence" = 1 AND "tax_filing_case_intake_spouse_permission"."previous_id" IS NULL)
    OR ("tax_filing_case_intake_spouse_permission"."sequence" > 1 AND "tax_filing_case_intake_spouse_permission"."previous_id" IS NOT NULL AND "tax_filing_case_intake_spouse_permission"."previous_id" <> "tax_filing_case_intake_spouse_permission"."id")),
	CONSTRAINT "intake_spouse_permission_session_ck" CHECK (octet_length("tax_filing_case_intake_spouse_permission"."actor_session_id") BETWEEN 1 AND 256
    AND "tax_filing_case_intake_spouse_permission"."actor_session_id" ~ '^[!-~]+$'),
	CONSTRAINT "intake_spouse_permission_reason_ck" CHECK (octet_length("tax_filing_case_intake_spouse_permission"."reason") BETWEEN 1 AND 512 AND "tax_filing_case_intake_spouse_permission"."reason" ~ '[^[:space:]]'),
	CONSTRAINT "intake_spouse_permission_time_ck" CHECK (isfinite("tax_filing_case_intake_spouse_permission"."created_at"))
);

--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_permission" ADD CONSTRAINT "intake_spouse_permission_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_permission" ADD CONSTRAINT "intake_spouse_permission_grantee_fk" FOREIGN KEY ("grantee_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_permission" ADD CONSTRAINT "intake_spouse_permission_actor_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_permission" ADD CONSTRAINT "intake_spouse_permission_previous_fk" FOREIGN KEY ("tax_filing_case_id","spouse_person_id","grantee_user_id","previous_id") REFERENCES "public"."tax_filing_case_intake_spouse_permission"("tax_filing_case_id","spouse_person_id","grantee_user_id","id") ON DELETE restrict ON UPDATE no action;

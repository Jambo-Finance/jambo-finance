-- Explicit development/mock intake only. Unregistered additive draft; no database activation.
CREATE TABLE "tax_filing_case_intake_submission_versions" (
	"handoff_id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"rule_selection_id" uuid NOT NULL,
	"rule_set_version_id" uuid NOT NULL,
	"tax_slayer_mapping_version_id" uuid,
	"version_snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_submission_snapshot_ck" CHECK (jsonb_typeof("tax_filing_case_intake_submission_versions"."version_snapshot") = 'object'
    AND octet_length("tax_filing_case_intake_submission_versions"."version_snapshot"::text) <= 524288),
	CONSTRAINT "intake_submission_time_ck" CHECK (isfinite("tax_filing_case_intake_submission_versions"."created_at"))
);

--> statement-breakpoint
CREATE TABLE "tax_filing_case_intake_review_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"reviewer_user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"grant_reason" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"revoked_by_user_id" text,
	"revoked_at" timestamp with time zone,
	"revocation_reason" text,
	CONSTRAINT "intake_review_membership_revision_ck" CHECK ("tax_filing_case_intake_review_grant"."membership_revision" > 0),
	CONSTRAINT "intake_review_reason_ck" CHECK (octet_length("tax_filing_case_intake_review_grant"."grant_reason") BETWEEN 1 AND 1024 AND "tax_filing_case_intake_review_grant"."grant_reason" ~ '[^[:space:]]'),
	CONSTRAINT "intake_review_granted_at_ck" CHECK (isfinite("tax_filing_case_intake_review_grant"."granted_at")),
	CONSTRAINT "intake_review_revocation_ck" CHECK ((
    "tax_filing_case_intake_review_grant"."revoked_at" IS NULL AND "tax_filing_case_intake_review_grant"."revoked_by_user_id" IS NULL AND "tax_filing_case_intake_review_grant"."revocation_reason" IS NULL
  ) OR (
    "tax_filing_case_intake_review_grant"."revoked_at" IS NOT NULL AND "tax_filing_case_intake_review_grant"."revoked_by_user_id" IS NOT NULL AND "tax_filing_case_intake_review_grant"."revocation_reason" IS NOT NULL
    AND isfinite("tax_filing_case_intake_review_grant"."revoked_at") AND "tax_filing_case_intake_review_grant"."revoked_at" >= "tax_filing_case_intake_review_grant"."granted_at"
    AND octet_length("tax_filing_case_intake_review_grant"."revocation_reason") BETWEEN 1 AND 1024 AND "tax_filing_case_intake_review_grant"."revocation_reason" ~ '[^[:space:]]'
  ))
);

--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_handoff_fk" FOREIGN KEY ("handoff_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_rule_fk" FOREIGN KEY ("rule_set_version_id") REFERENCES "public"."tax_filing_case_intake_rule_version"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_selection_fk" FOREIGN KEY ("tax_filing_case_id","rule_selection_id") REFERENCES "public"."tax_filing_case_intake_rule_selection"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_mapping_fk" FOREIGN KEY ("rule_set_version_id","tax_slayer_mapping_version_id") REFERENCES "public"."tax_filing_case_taxslayer_mapping_version"("rule_set_version_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_review_grant" ADD CONSTRAINT "intake_review_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_review_grant" ADD CONSTRAINT "intake_review_reviewer_fk" FOREIGN KEY ("reviewer_user_id") REFERENCES "public"."staff_workspace_membership"("user_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_review_grant" ADD CONSTRAINT "intake_review_grantor_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_review_grant" ADD CONSTRAINT "intake_review_revoker_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_review_active_grant_uq" ON "tax_filing_case_intake_review_grant" USING btree ("tax_filing_case_id","reviewer_user_id") WHERE "tax_filing_case_intake_review_grant"."revoked_at" IS NULL;

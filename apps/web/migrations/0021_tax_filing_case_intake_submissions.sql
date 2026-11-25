CREATE TABLE "tax_filing_case_guided_intake_handoff" (
	"id" uuid PRIMARY KEY NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"review_token" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "guided_intake_handoff_revision_ck" CHECK ("tax_filing_case_guided_intake_handoff"."revision" > 0),
	CONSTRAINT "guided_intake_handoff_session_ck" CHECK ("tax_filing_case_guided_intake_handoff"."actor_session_id" ~ '[^[:space:]]'),
	CONSTRAINT "guided_intake_handoff_token_ck" CHECK ("tax_filing_case_guided_intake_handoff"."review_token" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "guided_intake_handoff_snapshot_ck" CHECK (jsonb_typeof("tax_filing_case_guided_intake_handoff"."snapshot") = 'object'
    AND octet_length("tax_filing_case_guided_intake_handoff"."snapshot"::text) <= 524288),
	CONSTRAINT "guided_intake_handoff_time_ck" CHECK (isfinite("tax_filing_case_guided_intake_handoff"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_intake_rule_version" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"version" integer NOT NULL,
	"tax_year" integer NOT NULL,
	"questionnaire_version" integer NOT NULL,
	"checklist_version" text NOT NULL,
	"states" jsonb NOT NULL,
	"filing_statuses" jsonb NOT NULL,
	"definition" jsonb NOT NULL,
	"review_status" text DEFAULT 'draft' NOT NULL,
	"review_reference" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_rule_version_key_ck" CHECK (octet_length("tax_filing_case_intake_rule_version"."key") BETWEEN 1 AND 128
    AND "tax_filing_case_intake_rule_version"."key" ~ '^[a-z0-9][a-z0-9._:-]*$'),
	CONSTRAINT "intake_rule_version_numbers_ck" CHECK ("tax_filing_case_intake_rule_version"."version" > 0 AND "tax_filing_case_intake_rule_version"."questionnaire_version" > 0
    AND "tax_filing_case_intake_rule_version"."tax_year" BETWEEN 1900 AND 9999),
	CONSTRAINT "intake_rule_version_checklist_ck" CHECK (octet_length("tax_filing_case_intake_rule_version"."checklist_version") BETWEEN 1 AND 128
    AND "tax_filing_case_intake_rule_version"."checklist_version" ~ '[^[:space:]]'),
	CONSTRAINT "intake_rule_version_scope_ck" CHECK (jsonb_typeof("tax_filing_case_intake_rule_version"."states") = 'array'
    AND jsonb_array_length("tax_filing_case_intake_rule_version"."states") BETWEEN 1 AND 51
    AND octet_length("tax_filing_case_intake_rule_version"."states"::text) <= 1024
    AND jsonb_typeof("tax_filing_case_intake_rule_version"."filing_statuses") = 'array'
    AND jsonb_array_length("tax_filing_case_intake_rule_version"."filing_statuses") BETWEEN 1 AND 5
    AND octet_length("tax_filing_case_intake_rule_version"."filing_statuses"::text) <= 512),
	CONSTRAINT "intake_rule_version_definition_ck" CHECK (jsonb_typeof("tax_filing_case_intake_rule_version"."definition") = 'object'
    AND octet_length("tax_filing_case_intake_rule_version"."definition"::text) <= 131072),
	CONSTRAINT "intake_rule_version_review_ck" CHECK ("tax_filing_case_intake_rule_version"."review_status" IN ('draft', 'approved', 'local-rehearsal')
    AND (("tax_filing_case_intake_rule_version"."review_status" = 'draft' AND "tax_filing_case_intake_rule_version"."review_reference" IS NULL)
      OR ("tax_filing_case_intake_rule_version"."review_status" IN ('approved', 'local-rehearsal') AND "tax_filing_case_intake_rule_version"."review_reference" IS NOT NULL
        AND octet_length("tax_filing_case_intake_rule_version"."review_reference") BETWEEN 1 AND 512 AND "tax_filing_case_intake_rule_version"."review_reference" ~ '[^[:space:]]'))),
	CONSTRAINT "intake_rule_version_time_ck" CHECK (isfinite("tax_filing_case_intake_rule_version"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_taxslayer_mapping_version" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"version" integer NOT NULL,
	"rule_set_version_id" uuid NOT NULL,
	"provider_product" text NOT NULL,
	"provider_version" text,
	"office_profile" text NOT NULL,
	"definition" jsonb NOT NULL,
	"review_status" text DEFAULT 'draft' NOT NULL,
	"review_reference" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_mapping_version_rule_id_uq" UNIQUE("rule_set_version_id","id"),
	CONSTRAINT "intake_mapping_version_key_ck" CHECK (octet_length("tax_filing_case_taxslayer_mapping_version"."key") BETWEEN 1 AND 128
    AND "tax_filing_case_taxslayer_mapping_version"."key" ~ '^[a-z0-9][a-z0-9._:-]*$'),
	CONSTRAINT "intake_mapping_version_number_ck" CHECK ("tax_filing_case_taxslayer_mapping_version"."version" > 0),
	CONSTRAINT "intake_mapping_version_provider_ck" CHECK ("tax_filing_case_taxslayer_mapping_version"."provider_product" = 'proweb'
    AND ("tax_filing_case_taxslayer_mapping_version"."provider_version" IS NULL OR (octet_length("tax_filing_case_taxslayer_mapping_version"."provider_version") BETWEEN 1 AND 128
      AND "tax_filing_case_taxslayer_mapping_version"."provider_version" ~ '[^[:space:]]'))
    AND octet_length("tax_filing_case_taxslayer_mapping_version"."office_profile") BETWEEN 1 AND 128 AND "tax_filing_case_taxslayer_mapping_version"."office_profile" ~ '[^[:space:]]'),
	CONSTRAINT "intake_mapping_version_definition_ck" CHECK (jsonb_typeof("tax_filing_case_taxslayer_mapping_version"."definition") = 'object'
    AND octet_length("tax_filing_case_taxslayer_mapping_version"."definition"::text) <= 131072),
	CONSTRAINT "intake_mapping_version_review_ck" CHECK ("tax_filing_case_taxslayer_mapping_version"."review_status" IN ('draft', 'approved', 'local-rehearsal')
    AND (("tax_filing_case_taxslayer_mapping_version"."review_status" = 'draft' AND "tax_filing_case_taxslayer_mapping_version"."review_reference" IS NULL)
      OR ("tax_filing_case_taxslayer_mapping_version"."review_status" IN ('approved', 'local-rehearsal') AND "tax_filing_case_taxslayer_mapping_version"."review_reference" IS NOT NULL
        AND octet_length("tax_filing_case_taxslayer_mapping_version"."review_reference") BETWEEN 1 AND 512 AND "tax_filing_case_taxslayer_mapping_version"."review_reference" ~ '[^[:space:]]'))),
	CONSTRAINT "intake_mapping_version_time_ck" CHECK (isfinite("tax_filing_case_taxslayer_mapping_version"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_intake_rule_selection" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"previous_selection_id" uuid,
	"rule_set_version_id" uuid NOT NULL,
	"tax_slayer_mapping_version_id" uuid,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"answer_revision" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_rule_selection_case_id_uq" UNIQUE("tax_filing_case_id","id"),
	CONSTRAINT "intake_rule_selection_revision_ck" CHECK ("tax_filing_case_intake_rule_selection"."answer_revision" > 0 AND "tax_filing_case_intake_rule_selection"."sequence" > 0),
	CONSTRAINT "intake_rule_selection_previous_ck" CHECK (("tax_filing_case_intake_rule_selection"."sequence" = 1 AND "tax_filing_case_intake_rule_selection"."previous_selection_id" IS NULL)
    OR ("tax_filing_case_intake_rule_selection"."sequence" > 1 AND "tax_filing_case_intake_rule_selection"."previous_selection_id" IS NOT NULL AND "tax_filing_case_intake_rule_selection"."previous_selection_id" <> "tax_filing_case_intake_rule_selection"."id")),
	CONSTRAINT "intake_rule_selection_session_ck" CHECK (octet_length("tax_filing_case_intake_rule_selection"."actor_session_id") BETWEEN 1 AND 256
    AND "tax_filing_case_intake_rule_selection"."actor_session_id" ~ '[^[:space:]]'),
	CONSTRAINT "intake_rule_selection_snapshot_ck" CHECK (jsonb_typeof("tax_filing_case_intake_rule_selection"."snapshot") = 'object'
    AND octet_length("tax_filing_case_intake_rule_selection"."snapshot"::text) <= 524288),
	CONSTRAINT "intake_rule_selection_time_ck" CHECK (isfinite("tax_filing_case_intake_rule_selection"."created_at"))
);
--> statement-breakpoint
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
ALTER TABLE "tax_filing_case_guided_intake_handoff" ADD CONSTRAINT "tax_filing_case_guided_intake_handoff_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_guided_intake_handoff" ADD CONSTRAINT "guided_intake_handoff_core_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_taxslayer_mapping_version" ADD CONSTRAINT "intake_mapping_version_rule_fk" FOREIGN KEY ("rule_set_version_id") REFERENCES "public"."tax_filing_case_intake_rule_version"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_rule_selection" ADD CONSTRAINT "tax_filing_case_intake_rule_selection_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_rule_selection" ADD CONSTRAINT "intake_rule_selection_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_rule_selection" ADD CONSTRAINT "intake_rule_selection_rule_fk" FOREIGN KEY ("rule_set_version_id") REFERENCES "public"."tax_filing_case_intake_rule_version"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_rule_selection" ADD CONSTRAINT "intake_rule_selection_mapping_fk" FOREIGN KEY ("rule_set_version_id","tax_slayer_mapping_version_id") REFERENCES "public"."tax_filing_case_taxslayer_mapping_version"("rule_set_version_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_rule_selection" ADD CONSTRAINT "intake_rule_selection_previous_fk" FOREIGN KEY ("tax_filing_case_id","previous_selection_id") REFERENCES "public"."tax_filing_case_intake_rule_selection"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_handoff_fk" FOREIGN KEY ("handoff_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_rule_fk" FOREIGN KEY ("rule_set_version_id") REFERENCES "public"."tax_filing_case_intake_rule_version"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_selection_fk" FOREIGN KEY ("tax_filing_case_id","rule_selection_id") REFERENCES "public"."tax_filing_case_intake_rule_selection"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_submission_versions" ADD CONSTRAINT "intake_submission_mapping_fk" FOREIGN KEY ("rule_set_version_id","tax_slayer_mapping_version_id") REFERENCES "public"."tax_filing_case_taxslayer_mapping_version"("rule_set_version_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_review_grant" ADD CONSTRAINT "intake_review_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_review_grant" ADD CONSTRAINT "intake_review_reviewer_fk" FOREIGN KEY ("reviewer_user_id") REFERENCES "public"."staff_workspace_membership"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_review_grant" ADD CONSTRAINT "intake_review_grantor_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_review_grant" ADD CONSTRAINT "intake_review_revoker_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "guided_intake_handoff_actor_request_uq" ON "tax_filing_case_guided_intake_handoff" USING btree ("actor_user_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "guided_intake_handoff_case_review_uq" ON "tax_filing_case_guided_intake_handoff" USING btree ("tax_filing_case_id","review_token");--> statement-breakpoint
CREATE UNIQUE INDEX "intake_rule_version_key_uq" ON "tax_filing_case_intake_rule_version" USING btree ("key","version");--> statement-breakpoint
CREATE UNIQUE INDEX "intake_mapping_version_key_uq" ON "tax_filing_case_taxslayer_mapping_version" USING btree ("key","version");--> statement-breakpoint
CREATE UNIQUE INDEX "intake_rule_selection_sequence_uq" ON "tax_filing_case_intake_rule_selection" USING btree ("tax_filing_case_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "intake_rule_selection_request_uq" ON "tax_filing_case_intake_rule_selection" USING btree ("actor_user_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "intake_review_active_grant_uq" ON "tax_filing_case_intake_review_grant" USING btree ("tax_filing_case_id","reviewer_user_id") WHERE "tax_filing_case_intake_review_grant"."revoked_at" IS NULL;

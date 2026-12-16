CREATE TABLE "tax_filing_case_intake_case_authority" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"approval_id" uuid NOT NULL,
	"approval_revision" integer NOT NULL,
	"scope_sha256" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"verified_by_user_id" text NOT NULL,
	"evidence_reference" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "intake_case_authority_revision_ck" CHECK ("tax_filing_case_intake_case_authority"."approval_revision" > 0),
	CONSTRAINT "intake_case_authority_hash_ck" CHECK ("tax_filing_case_intake_case_authority"."scope_sha256" COLLATE "C" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_case_authority_evidence_ck" CHECK (jsonb_typeof("tax_filing_case_intake_case_authority"."evidence") = 'object'
    AND octet_length("tax_filing_case_intake_case_authority"."evidence"::text) <= 524288),
	CONSTRAINT "intake_case_authority_time_ck" CHECK (isfinite("tax_filing_case_intake_case_authority"."starts_at") AND isfinite("tax_filing_case_intake_case_authority"."expires_at")
    AND "tax_filing_case_intake_case_authority"."expires_at" > "tax_filing_case_intake_case_authority"."starts_at" AND ("tax_filing_case_intake_case_authority"."revoked_at" IS NULL OR isfinite("tax_filing_case_intake_case_authority"."revoked_at")))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_intake_release_approval" (
	"id" uuid PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"scope_key" text NOT NULL,
	"profile" jsonb NOT NULL,
	"profile_sha256" text NOT NULL,
	"approved_by_user_id" text NOT NULL,
	"approval_reference" uuid NOT NULL,
	"primary_approver_id" text NOT NULL,
	"backup_approver_id" text NOT NULL,
	"operations_user_id" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "intake_release_approval_revision_ck" CHECK ("tax_filing_case_intake_release_approval"."revision" > 0),
	CONSTRAINT "intake_release_approval_scope_ck" CHECK (octet_length("tax_filing_case_intake_release_approval"."scope_key") BETWEEN 1 AND 128
    AND "tax_filing_case_intake_release_approval"."scope_key" = btrim("tax_filing_case_intake_release_approval"."scope_key") AND "tax_filing_case_intake_release_approval"."scope_key" ~ '[^[:space:]]'
    AND "tax_filing_case_intake_release_approval"."scope_key" !~ '[[:cntrl:]]'),
	CONSTRAINT "intake_release_approval_profile_ck" CHECK (jsonb_typeof("tax_filing_case_intake_release_approval"."profile") = 'object'
    AND octet_length("tax_filing_case_intake_release_approval"."profile"::text) <= 524288),
	CONSTRAINT "intake_release_approval_hash_ck" CHECK ("tax_filing_case_intake_release_approval"."profile_sha256" COLLATE "C" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_release_approval_approvers_ck" CHECK ("tax_filing_case_intake_release_approval"."primary_approver_id" <> "tax_filing_case_intake_release_approval"."backup_approver_id"),
	CONSTRAINT "intake_release_approval_time_ck" CHECK (isfinite("tax_filing_case_intake_release_approval"."starts_at") AND isfinite("tax_filing_case_intake_release_approval"."expires_at")
    AND "tax_filing_case_intake_release_approval"."expires_at" > "tax_filing_case_intake_release_approval"."starts_at" AND ("tax_filing_case_intake_release_approval"."revoked_at" IS NULL OR isfinite("tax_filing_case_intake_release_approval"."revoked_at")))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_intake_staff_handoff" (
	"tax_filing_case_id" uuid PRIMARY KEY NOT NULL,
	"submission_id" uuid NOT NULL,
	"case_authority_id" uuid NOT NULL,
	"authority_sha256" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_staff_handoff_hash_ck" CHECK ("tax_filing_case_intake_staff_handoff"."authority_sha256" COLLATE "C" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_staff_handoff_time_ck" CHECK (isfinite("tax_filing_case_intake_staff_handoff"."recorded_at"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_case_authority_case_id_uq" ON "tax_filing_case_intake_case_authority" USING btree ("tax_filing_case_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_case_authority_active_scope_uq" ON "tax_filing_case_intake_case_authority" USING btree ("tax_filing_case_id","approval_id","scope_sha256") WHERE "tax_filing_case_intake_case_authority"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_release_approval_revision_uq" ON "tax_filing_case_intake_release_approval" USING btree ("id","revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "intake_staff_handoff_submission_uq" ON "tax_filing_case_intake_staff_handoff" USING btree ("submission_id");
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_case_authority" ADD CONSTRAINT "tax_filing_case_intake_case_authority_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_case_authority" ADD CONSTRAINT "tax_filing_case_intake_case_authority_verified_by_user_id_user_id_fk" FOREIGN KEY ("verified_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_case_authority" ADD CONSTRAINT "intake_case_authority_approval_fk" FOREIGN KEY ("approval_id","approval_revision") REFERENCES "public"."tax_filing_case_intake_release_approval"("id","revision") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_release_approval" ADD CONSTRAINT "tax_filing_case_intake_release_approval_approved_by_user_id_user_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_release_approval" ADD CONSTRAINT "tax_filing_case_intake_release_approval_primary_approver_id_user_id_fk" FOREIGN KEY ("primary_approver_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_release_approval" ADD CONSTRAINT "tax_filing_case_intake_release_approval_backup_approver_id_user_id_fk" FOREIGN KEY ("backup_approver_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_release_approval" ADD CONSTRAINT "tax_filing_case_intake_release_approval_operations_user_id_user_id_fk" FOREIGN KEY ("operations_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_staff_handoff" ADD CONSTRAINT "tax_filing_case_intake_staff_handoff_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_staff_handoff" ADD CONSTRAINT "tax_filing_case_intake_staff_handoff_submission_id_tax_filing_case_guided_intake_handoff_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_staff_handoff" ADD CONSTRAINT "intake_staff_handoff_authority_fk" FOREIGN KEY ("tax_filing_case_id","case_authority_id") REFERENCES "public"."tax_filing_case_intake_case_authority"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON TABLE "tax_filing_case_intake_case_authority", "tax_filing_case_intake_release_approval", "tax_filing_case_intake_staff_handoff" FROM PUBLIC;

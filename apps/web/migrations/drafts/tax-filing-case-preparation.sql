CREATE TABLE "tax_filing_preparation_worker" (
	"user_id" text PRIMARY KEY NOT NULL,
	"membership_revision" integer NOT NULL,
	"scope_key" text NOT NULL,
	"level" text NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "preparation_worker_revision_ck" CHECK ("tax_filing_preparation_worker"."membership_revision" > 0),
	CONSTRAINT "preparation_worker_scope_ck" CHECK (octet_length("tax_filing_preparation_worker"."scope_key") <= 128 AND "tax_filing_preparation_worker"."scope_key" ~ '[^[:space:]]'),
	CONSTRAINT "preparation_worker_level_ck" CHECK ("tax_filing_preparation_worker"."level" IN ('junior', 'senior')),
	CONSTRAINT "preparation_worker_revoked_at_ck" CHECK ("tax_filing_preparation_worker"."revoked_at" IS NULL OR isfinite("tax_filing_preparation_worker"."revoked_at"))
);

--> statement-breakpoint
CREATE TABLE "tax_filing_preparation_case" (
	"case_id" uuid PRIMARY KEY NOT NULL,
	"scope_key" text NOT NULL,
	"consent_current" boolean DEFAULT false NOT NULL,
	"readiness_current" boolean DEFAULT false NOT NULL,
	"primary_approver_id" text NOT NULL,
	"backup_approver_id" text NOT NULL,
	"operations_user_id" text NOT NULL,
	CONSTRAINT "preparation_case_scope_ck" CHECK (octet_length("tax_filing_preparation_case"."scope_key") <= 128 AND "tax_filing_preparation_case"."scope_key" ~ '[^[:space:]]'),
	CONSTRAINT "preparation_case_distinct_approvers_ck" CHECK ("tax_filing_preparation_case"."primary_approver_id" <> "tax_filing_preparation_case"."backup_approver_id")
);

--> statement-breakpoint
CREATE TABLE "tax_filing_preparation_pickup" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"worker_id" text NOT NULL,
	"worker_revision" integer NOT NULL,
	"state" text NOT NULL,
	"approver_id" text,
	"requested_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"source_assignment_id" uuid,
	CONSTRAINT "preparation_pickup_source_assignment_ck" CHECK ("tax_filing_preparation_pickup"."source_assignment_id" IS NULL OR (
    "tax_filing_preparation_pickup"."source_assignment_id" <> "tax_filing_preparation_pickup"."id" AND "tax_filing_preparation_pickup"."approver_id" IS NOT NULL AND "tax_filing_preparation_pickup"."expires_at" IS NOT NULL)),
	CONSTRAINT "preparation_pickup_revision_ck" CHECK ("tax_filing_preparation_pickup"."worker_revision" > 0),
	CONSTRAINT "preparation_pickup_state_ck" CHECK (
    "tax_filing_preparation_pickup"."state" IN ('pending', 'assigned', 'declined', 'withdrawn', 'expired', 'ineligible')
    AND ("tax_filing_preparation_pickup"."state" = 'pending') = ("tax_filing_preparation_pickup"."decided_at" IS NULL)
    AND (
      "tax_filing_preparation_pickup"."approver_id" IS NOT NULL AND "tax_filing_preparation_pickup"."expires_at" IS NOT NULL
      OR "tax_filing_preparation_pickup"."state" = 'assigned' AND "tax_filing_preparation_pickup"."approver_id" IS NULL AND "tax_filing_preparation_pickup"."expires_at" IS NULL
    )
  ),
	CONSTRAINT "preparation_pickup_time_ck" CHECK (
    isfinite("tax_filing_preparation_pickup"."requested_at")
    AND ("tax_filing_preparation_pickup"."expires_at" IS NULL OR (isfinite("tax_filing_preparation_pickup"."expires_at") AND "tax_filing_preparation_pickup"."expires_at" > "tax_filing_preparation_pickup"."requested_at"))
    AND ("tax_filing_preparation_pickup"."decided_at" IS NULL OR (isfinite("tax_filing_preparation_pickup"."decided_at") AND "tax_filing_preparation_pickup"."decided_at" >= "tax_filing_preparation_pickup"."requested_at"))
    AND ("tax_filing_preparation_pickup"."ended_at" IS NULL OR ("tax_filing_preparation_pickup"."state" = 'assigned' AND isfinite("tax_filing_preparation_pickup"."ended_at") AND "tax_filing_preparation_pickup"."ended_at" >= "tax_filing_preparation_pickup"."decided_at"))
  )
);

--> statement-breakpoint
CREATE TABLE "tax_filing_preparation_contributor" (
	"case_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"joined_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "preparation_contributor_case_user_pk" PRIMARY KEY("case_id","user_id"),
	CONSTRAINT "preparation_contributor_revision_ck" CHECK ("tax_filing_preparation_contributor"."membership_revision" > 0),
	CONSTRAINT "preparation_contributor_time_ck" CHECK (isfinite("tax_filing_preparation_contributor"."joined_at"))
);

--> statement-breakpoint
CREATE TABLE "tax_filing_preparation_action" (
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"input_id" uuid NOT NULL,
	"pickup_id" uuid NOT NULL,
	"target_user_id" text,
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "preparation_action_request_pk" PRIMARY KEY("actor_user_id","request_id"),
	CONSTRAINT "preparation_action_operation_ck" CHECK (
    "tax_filing_preparation_action"."operation" IN ('pickup', 'approve', 'decline', 'withdraw', 'activateBackup', 'join', 'takeOver', 'reassign')
    AND CASE WHEN "tax_filing_preparation_action"."operation" IN ('takeOver', 'reassign')
      THEN "tax_filing_preparation_action"."target_user_id" IS NOT NULL AND "tax_filing_preparation_action"."input_id" <> "tax_filing_preparation_action"."pickup_id"
      ELSE "tax_filing_preparation_action"."target_user_id" IS NULL AND ("tax_filing_preparation_action"."operation" = 'pickup' OR "tax_filing_preparation_action"."input_id" = "tax_filing_preparation_action"."pickup_id")
    END
  ),
	CONSTRAINT "preparation_action_session_ck" CHECK ("tax_filing_preparation_action"."actor_session_id" ~ '[^[:space:]]'),
	CONSTRAINT "preparation_action_time_ck" CHECK (isfinite("tax_filing_preparation_action"."occurred_at"))
);

--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_worker" ADD CONSTRAINT "tax_filing_preparation_worker_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "tax_filing_preparation_case_case_id_tax_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "tax_filing_preparation_case_primary_approver_id_user_id_fk" FOREIGN KEY ("primary_approver_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "tax_filing_preparation_case_backup_approver_id_user_id_fk" FOREIGN KEY ("backup_approver_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "tax_filing_preparation_case_operations_user_id_user_id_fk" FOREIGN KEY ("operations_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_pickup" ADD CONSTRAINT "tax_filing_preparation_pickup_worker_id_user_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_pickup" ADD CONSTRAINT "tax_filing_preparation_pickup_approver_id_user_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_pickup" ADD CONSTRAINT "preparation_pickup_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_preparation_case"("case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_contributor" ADD CONSTRAINT "tax_filing_preparation_contributor_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_contributor" ADD CONSTRAINT "preparation_contributor_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_preparation_case"("case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "tax_filing_preparation_action_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "tax_filing_preparation_action_target_user_id_user_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "preparation_action_pickup_fk" FOREIGN KEY ("pickup_id") REFERENCES "public"."tax_filing_preparation_pickup"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "preparation_case_available_ix" ON "tax_filing_preparation_case" USING btree ("scope_key","case_id") WHERE "tax_filing_preparation_case"."consent_current" AND "tax_filing_preparation_case"."readiness_current";
--> statement-breakpoint
CREATE INDEX "preparation_case_operations_ix" ON "tax_filing_preparation_case" USING btree ("operations_user_id","case_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_pickup_case_id_uq" ON "tax_filing_preparation_pickup" USING btree ("case_id","id");
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_pickup" ADD CONSTRAINT "preparation_pickup_source_assignment_fk" FOREIGN KEY ("case_id","source_assignment_id") REFERENCES "public"."tax_filing_preparation_pickup"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_pickup_active_case_uq" ON "tax_filing_preparation_pickup" USING btree ("case_id") WHERE "tax_filing_preparation_pickup"."ended_at" IS NULL AND ("tax_filing_preparation_pickup"."state" = 'assigned' OR ("tax_filing_preparation_pickup"."state" = 'pending' AND "tax_filing_preparation_pickup"."source_assignment_id" IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_pickup_pending_transfer_uq" ON "tax_filing_preparation_pickup" USING btree ("case_id") WHERE "tax_filing_preparation_pickup"."state" = 'pending' AND "tax_filing_preparation_pickup"."source_assignment_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_pickup_active_worker_uq" ON "tax_filing_preparation_pickup" USING btree ("worker_id") WHERE "tax_filing_preparation_pickup"."state" IN ('pending', 'assigned') AND "tax_filing_preparation_pickup"."ended_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "preparation_pickup_approvals_ix" ON "tax_filing_preparation_pickup" USING btree ("approver_id","requested_at","id") WHERE "tax_filing_preparation_pickup"."state" = 'pending';
--> statement-breakpoint
CREATE INDEX "preparation_pickup_worker_history_ix" ON "tax_filing_preparation_pickup" USING btree ("worker_id","requested_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "preparation_action_pickup_ix" ON "tax_filing_preparation_action" USING btree ("pickup_id","occurred_at","request_id");
--> statement-breakpoint
CREATE TABLE "tax_filing_preparation_access_review" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE restrict,
	"membership_revision" integer NOT NULL,
	"scope_key" text NOT NULL,
	"reference" text NOT NULL,
	"worksite" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"approved_at" timestamp with time zone,
	"approved_by_user_id" text REFERENCES "public"."user"("id") ON DELETE restrict,
	"approved_by_session_id" text,
	"approval_request_id" uuid,
	CONSTRAINT "preparation_access_review_revision_ck" CHECK ("membership_revision" > 0),
	CONSTRAINT "preparation_access_review_evidence_ck" CHECK (
		octet_length("scope_key") BETWEEN 1 AND 128 AND "scope_key" ~ '[^[:space:]]'
		AND octet_length("reference") BETWEEN 1 AND 128 AND "reference" ~ '[^[:space:]]'
		AND octet_length("worksite") BETWEEN 1 AND 256 AND "worksite" ~ '[^[:space:]]'
		AND isfinite("expires_at")),
	CONSTRAINT "preparation_access_review_approval_ck" CHECK (
		("approved_at" IS NULL AND "approved_by_user_id" IS NULL
			AND "approved_by_session_id" IS NULL AND "approval_request_id" IS NULL)
		OR ("approved_at" IS NOT NULL AND isfinite("approved_at") AND "approved_at" < "expires_at"
			AND "approved_by_user_id" IS NOT NULL AND "approved_by_user_id" <> "user_id"
			AND "approved_by_session_id" IS NOT NULL AND "approved_by_session_id" ~ '[^[:space:]]'
			AND "approval_request_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_access_review_member_scope_uq" ON "tax_filing_preparation_access_review" USING btree ("user_id","membership_revision","scope_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_access_review_request_uq" ON "tax_filing_preparation_access_review" USING btree ("approved_by_user_id","approval_request_id");

CREATE TABLE "identity_review_subject" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"purpose" text DEFAULT 'document_collection' NOT NULL,
	"taxpayer_user_id" text,
	"current_input_revision" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_review_subject_case_uq" UNIQUE("id","tax_filing_case_id"),
	CONSTRAINT "identity_review_subject_scope_uq" UNIQUE("id","tax_filing_case_id","purpose"),
	CONSTRAINT "identity_review_subject_purpose_ck" CHECK ("identity_review_subject"."purpose" = 'document_collection'),
	CONSTRAINT "identity_review_subject_revision_ck" CHECK ("identity_review_subject"."current_input_revision" >= 0 AND "identity_review_subject"."revision" > 0),
	CONSTRAINT "identity_review_subject_time_ck" CHECK (isfinite("identity_review_subject"."created_at") AND isfinite("identity_review_subject"."updated_at")
    AND "identity_review_subject"."updated_at" >= "identity_review_subject"."created_at")
);
--> statement-breakpoint
CREATE TABLE "identity_review_case_association" (
	"tax_filing_case_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"recorded_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_review_case_association_pk" PRIMARY KEY("tax_filing_case_id","user_id","kind"),
	CONSTRAINT "identity_review_case_association_kind_ck" CHECK ("identity_review_case_association"."kind" IN ('creator', 'client', 'taxpayer')),
	CONSTRAINT "identity_review_case_association_time_ck" CHECK (isfinite("identity_review_case_association"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "identity_review_input" (
	"taxpayer_subject_id" uuid NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"purpose" text DEFAULT 'document_collection' NOT NULL,
	"input_revision" integer NOT NULL,
	"legal_name" text NOT NULL,
	"date_of_birth" date NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_review_input_pk" PRIMARY KEY("taxpayer_subject_id","input_revision"),
	CONSTRAINT "identity_review_input_scope_uq" UNIQUE("tax_filing_case_id","taxpayer_subject_id","purpose","input_revision"),
	CONSTRAINT "identity_review_input_purpose_ck" CHECK ("identity_review_input"."purpose" = 'document_collection'),
	CONSTRAINT "identity_review_input_revision_ck" CHECK ("identity_review_input"."input_revision" > 0),
	CONSTRAINT "identity_review_input_name_ck" CHECK ("identity_review_input"."legal_name" ~ '[^[:space:]]'
    AND "identity_review_input"."legal_name" !~ '[[:cntrl:]]' AND octet_length("identity_review_input"."legal_name") <= 1024),
	CONSTRAINT "identity_review_input_birth_date_ck" CHECK (isfinite("identity_review_input"."date_of_birth")
    AND "identity_review_input"."date_of_birth" BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
	CONSTRAINT "identity_review_input_time_ck" CHECK (isfinite("identity_review_input"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "identity_review_evidence_version" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"taxpayer_subject_id" uuid NOT NULL,
	"purpose" text DEFAULT 'document_collection' NOT NULL,
	"input_revision" integer NOT NULL,
	"artifact_id" uuid NOT NULL,
	"artifact_version" text NOT NULL,
	"sha256" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"policy_version" text NOT NULL,
	"custody_state" text DEFAULT 'pending' NOT NULL,
	"retention_state" text DEFAULT 'pending' NOT NULL,
	"safety_state" text DEFAULT 'pending' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_review_evidence_scope_uq" UNIQUE("id","tax_filing_case_id","taxpayer_subject_id","purpose","input_revision","policy_version"),
	CONSTRAINT "identity_review_evidence_purpose_ck" CHECK ("identity_review_evidence_version"."purpose" = 'document_collection'),
	CONSTRAINT "identity_review_evidence_revision_ck" CHECK ("identity_review_evidence_version"."input_revision" > 0 AND "identity_review_evidence_version"."revision" > 0),
	CONSTRAINT "identity_review_evidence_version_ck" CHECK ("identity_review_evidence_version"."artifact_version" ~ '[^[:space:]]'
    AND "identity_review_evidence_version"."artifact_version" !~ '[[:cntrl:]]' AND octet_length("identity_review_evidence_version"."artifact_version") <= 1024
    AND "identity_review_evidence_version"."policy_version" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
	CONSTRAINT "identity_review_evidence_file_ck" CHECK ("identity_review_evidence_version"."sha256" ~ '^[0-9a-f]{64}$'
    AND "identity_review_evidence_version"."content_type" ~ '^[a-z0-9][a-z0-9.+-]{0,126}/[a-z0-9][a-z0-9.+-]{0,126}$'
    AND "identity_review_evidence_version"."size_bytes" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "identity_review_evidence_states_ck" CHECK ("identity_review_evidence_version"."custody_state" IN ('pending', 'active', 'unavailable')
    AND "identity_review_evidence_version"."retention_state" IN ('pending', 'active', 'expired')
    AND "identity_review_evidence_version"."safety_state" IN ('pending', 'safe', 'rejected', 'unavailable')),
	CONSTRAINT "identity_review_evidence_time_ck" CHECK (isfinite("identity_review_evidence_version"."created_at") AND isfinite("identity_review_evidence_version"."updated_at")
    AND "identity_review_evidence_version"."updated_at" >= "identity_review_evidence_version"."created_at")
);
--> statement-breakpoint
CREATE TABLE "identity_review_submission" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"taxpayer_subject_id" uuid NOT NULL,
	"purpose" text DEFAULT 'document_collection' NOT NULL,
	"input_revision" integer NOT NULL,
	"submission_revision" integer NOT NULL,
	"evidence_version_id" uuid NOT NULL,
	"policy_version" text NOT NULL,
	"submitted_by_user_id" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_review_submission_revision_uq" UNIQUE("taxpayer_subject_id","submission_revision"),
	CONSTRAINT "identity_review_submission_claim_uq" UNIQUE("id","submission_revision","input_revision"),
	CONSTRAINT "identity_review_submission_scope_uq" UNIQUE("id","tax_filing_case_id","taxpayer_subject_id","purpose","input_revision","submission_revision"),
	CONSTRAINT "identity_review_submission_purpose_ck" CHECK ("identity_review_submission"."purpose" = 'document_collection'),
	CONSTRAINT "identity_review_submission_revision_ck" CHECK ("identity_review_submission"."input_revision" > 0 AND "identity_review_submission"."submission_revision" > 0),
	CONSTRAINT "identity_review_submission_policy_ck" CHECK ("identity_review_submission"."policy_version" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
	CONSTRAINT "identity_review_submission_time_ck" CHECK (isfinite("identity_review_submission"."submitted_at"))
);
--> statement-breakpoint
CREATE TABLE "identity_review_reviewer_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"revocation_reason" text,
	CONSTRAINT "identity_review_reviewer_grant_user_uq" UNIQUE("id","user_id"),
	CONSTRAINT "identity_review_reviewer_grant_member_uq" UNIQUE("id","user_id","membership_revision"),
	CONSTRAINT "identity_review_reviewer_grant_revision_ck" CHECK ("identity_review_reviewer_grant"."membership_revision" > 0 AND "identity_review_reviewer_grant"."revision" > 0),
	CONSTRAINT "identity_review_reviewer_grant_revocation_ck" CHECK (("identity_review_reviewer_grant"."revoked_at" IS NULL
    AND "identity_review_reviewer_grant"."revoked_by_user_id" IS NULL AND "identity_review_reviewer_grant"."revocation_reason" IS NULL)
    OR ("identity_review_reviewer_grant"."revoked_at" IS NOT NULL AND "identity_review_reviewer_grant"."revoked_by_user_id" IS NOT NULL
      AND "identity_review_reviewer_grant"."revocation_reason" IS NOT NULL AND isfinite("identity_review_reviewer_grant"."revoked_at")
      AND "identity_review_reviewer_grant"."revoked_at" >= "identity_review_reviewer_grant"."granted_at" AND "identity_review_reviewer_grant"."revocation_reason" ~ '[^[:space:]]'
      AND octet_length("identity_review_reviewer_grant"."revocation_reason") <= 1024)),
	CONSTRAINT "identity_review_reviewer_grant_time_ck" CHECK (isfinite("identity_review_reviewer_grant"."granted_at"))
);
--> statement-breakpoint
CREATE TABLE "identity_review_claim" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"submission_id" uuid NOT NULL,
	"submission_revision" integer NOT NULL,
	"input_revision" integer NOT NULL,
	"reviewer_user_id" text NOT NULL,
	"reviewer_grant_id" uuid NOT NULL,
	"reviewer_grant_revision" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_by_user_id" text,
	"end_reason" text,
	CONSTRAINT "identity_review_claim_decision_uq" UNIQUE("id","submission_id","reviewer_user_id","reviewer_grant_id"),
	CONSTRAINT "identity_review_claim_revision_ck" CHECK ("identity_review_claim"."input_revision" > 0 AND "identity_review_claim"."submission_revision" > 0
    AND "identity_review_claim"."reviewer_grant_revision" > 0 AND "identity_review_claim"."revision" > 0),
	CONSTRAINT "identity_review_claim_end_ck" CHECK (("identity_review_claim"."ended_at" IS NULL AND "identity_review_claim"."ended_by_user_id" IS NULL AND "identity_review_claim"."end_reason" IS NULL)
    OR ("identity_review_claim"."ended_at" IS NOT NULL AND "identity_review_claim"."ended_by_user_id" IS NOT NULL AND "identity_review_claim"."end_reason" IS NOT NULL
      AND "identity_review_claim"."end_reason" IN ('released', 'decided', 'superseded')
      AND isfinite("identity_review_claim"."ended_at") AND "identity_review_claim"."ended_at" >= "identity_review_claim"."claimed_at")),
	CONSTRAINT "identity_review_claim_time_ck" CHECK (isfinite("identity_review_claim"."claimed_at"))
);
--> statement-breakpoint
CREATE TABLE "identity_review_decision" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"submission_id" uuid NOT NULL,
	"submission_revision" integer NOT NULL,
	"input_revision" integer NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"taxpayer_subject_id" uuid NOT NULL,
	"purpose" text DEFAULT 'document_collection' NOT NULL,
	"claim_id" uuid NOT NULL,
	"claim_revision" integer NOT NULL,
	"reviewer_user_id" text NOT NULL,
	"reviewer_grant_id" uuid NOT NULL,
	"reviewer_grant_revision" integer NOT NULL,
	"reviewer_membership_revision" integer NOT NULL,
	"outcome" text NOT NULL,
	"government_photo_id_current" boolean,
	"name_and_date_of_birth_match" boolean,
	"client_message" text,
	"request_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_review_decision_submission_uq" UNIQUE("submission_id"),
	CONSTRAINT "identity_review_decision_request_uq" UNIQUE("reviewer_user_id","request_id"),
	CONSTRAINT "identity_review_decision_purpose_ck" CHECK ("identity_review_decision"."purpose" = 'document_collection'),
	CONSTRAINT "identity_review_decision_revision_ck" CHECK ("identity_review_decision"."submission_revision" > 0 AND "identity_review_decision"."input_revision" > 0
    AND "identity_review_decision"."claim_revision" > 0 AND "identity_review_decision"."reviewer_grant_revision" > 0 AND "identity_review_decision"."reviewer_membership_revision" > 0),
	CONSTRAINT "identity_review_decision_outcome_ck" CHECK ("identity_review_decision"."outcome" IN ('approved', 'changes-requested')
    AND ("identity_review_decision"."outcome" <> 'changes-requested' OR "identity_review_decision"."client_message" IS NOT NULL)),
	CONSTRAINT "identity_review_decision_approval_ck" CHECK ("identity_review_decision"."outcome" <> 'approved'
    OR ("identity_review_decision"."government_photo_id_current" IS TRUE AND "identity_review_decision"."name_and_date_of_birth_match" IS TRUE)),
	CONSTRAINT "identity_review_decision_message_ck" CHECK ("identity_review_decision"."client_message" IS NULL
    OR ("identity_review_decision"."client_message" ~ '[^[:space:]]' AND octet_length("identity_review_decision"."client_message") <= 1024)),
	CONSTRAINT "identity_review_decision_time_ck" CHECK (isfinite("identity_review_decision"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "identity_review_command" (
	"actor_user_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"payload_hash" text NOT NULL,
	"result_resource_id" uuid NOT NULL,
	"result_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_review_command_pk" PRIMARY KEY("actor_user_id","request_id"),
	CONSTRAINT "identity_review_command_operation_ck" CHECK ("identity_review_command"."operation" IN ('bind-self', 'submit', 'claim', 'release-claim', 'decide')),
	CONSTRAINT "identity_review_command_hash_ck" CHECK ("identity_review_command"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "identity_review_command_revision_ck" CHECK ("identity_review_command"."result_revision" > 0),
	CONSTRAINT "identity_review_command_time_ck" CHECK (isfinite("identity_review_command"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "identity_review_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"action" text NOT NULL,
	"tax_filing_case_id" uuid,
	"taxpayer_subject_id" uuid,
	"resource_id" uuid NOT NULL,
	"previous_revision" integer,
	"revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "identity_review_event_session_ck" CHECK ("identity_review_event"."actor_session_id" ~ '[^[:space:]]'
    AND octet_length("identity_review_event"."actor_session_id") <= 512),
	CONSTRAINT "identity_review_event_action_ck" CHECK ("identity_review_event"."action" IN ('subject.bound', 'case.associated', 'input.revised',
    'evidence.recorded', 'evidence.state_changed', 'submission.created', 'review.claimed',
    'review.released', 'review.decided', 'reviewer.granted', 'reviewer.revoked')),
	CONSTRAINT "identity_review_event_scope_ck" CHECK (("identity_review_event"."action" IN ('reviewer.granted', 'reviewer.revoked')
    AND "identity_review_event"."tax_filing_case_id" IS NULL AND "identity_review_event"."taxpayer_subject_id" IS NULL)
    OR ("identity_review_event"."action" = 'case.associated' AND "identity_review_event"."tax_filing_case_id" IS NOT NULL AND "identity_review_event"."taxpayer_subject_id" IS NULL)
    OR ("identity_review_event"."action" NOT IN ('reviewer.granted', 'reviewer.revoked', 'case.associated')
      AND "identity_review_event"."tax_filing_case_id" IS NOT NULL AND "identity_review_event"."taxpayer_subject_id" IS NOT NULL)),
	CONSTRAINT "identity_review_event_revision_ck" CHECK ("identity_review_event"."revision" > 0
    AND ("identity_review_event"."previous_revision" IS NULL OR "identity_review_event"."previous_revision" > 0)),
	CONSTRAINT "identity_review_event_time_ck" CHECK (isfinite("identity_review_event"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "identity_review_subject" ADD CONSTRAINT "identity_review_subject_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_subject" ADD CONSTRAINT "identity_review_subject_taxpayer_user_id_user_id_fk" FOREIGN KEY ("taxpayer_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_subject" ADD CONSTRAINT "identity_review_subject_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_case_association" ADD CONSTRAINT "identity_review_case_association_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_case_association" ADD CONSTRAINT "identity_review_case_association_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_case_association" ADD CONSTRAINT "identity_review_case_association_recorded_by_user_id_user_id_fk" FOREIGN KEY ("recorded_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_input" ADD CONSTRAINT "identity_review_input_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_input" ADD CONSTRAINT "identity_review_input_subject_fk" FOREIGN KEY ("taxpayer_subject_id","tax_filing_case_id","purpose") REFERENCES "public"."identity_review_subject"("id","tax_filing_case_id","purpose") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_evidence_version" ADD CONSTRAINT "identity_review_evidence_version_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_evidence_version" ADD CONSTRAINT "identity_review_evidence_input_fk" FOREIGN KEY ("tax_filing_case_id","taxpayer_subject_id","purpose","input_revision") REFERENCES "public"."identity_review_input"("tax_filing_case_id","taxpayer_subject_id","purpose","input_revision") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_submission" ADD CONSTRAINT "identity_review_submission_submitted_by_user_id_user_id_fk" FOREIGN KEY ("submitted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_submission" ADD CONSTRAINT "identity_review_submission_evidence_fk" FOREIGN KEY ("evidence_version_id","tax_filing_case_id","taxpayer_subject_id","purpose","input_revision","policy_version") REFERENCES "public"."identity_review_evidence_version"("id","tax_filing_case_id","taxpayer_subject_id","purpose","input_revision","policy_version") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_reviewer_grant" ADD CONSTRAINT "identity_review_reviewer_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_reviewer_grant" ADD CONSTRAINT "identity_review_reviewer_grant_granted_by_user_id_user_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_reviewer_grant" ADD CONSTRAINT "identity_review_reviewer_grant_revoked_by_user_id_user_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_claim" ADD CONSTRAINT "identity_review_claim_reviewer_user_id_user_id_fk" FOREIGN KEY ("reviewer_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_claim" ADD CONSTRAINT "identity_review_claim_ended_by_user_id_user_id_fk" FOREIGN KEY ("ended_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_claim" ADD CONSTRAINT "identity_review_claim_submission_fk" FOREIGN KEY ("submission_id","submission_revision","input_revision") REFERENCES "public"."identity_review_submission"("id","submission_revision","input_revision") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_claim" ADD CONSTRAINT "identity_review_claim_grant_fk" FOREIGN KEY ("reviewer_grant_id","reviewer_user_id") REFERENCES "public"."identity_review_reviewer_grant"("id","user_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_decision" ADD CONSTRAINT "identity_review_decision_reviewer_user_id_user_id_fk" FOREIGN KEY ("reviewer_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_decision" ADD CONSTRAINT "identity_review_decision_submission_fk" FOREIGN KEY ("submission_id","tax_filing_case_id","taxpayer_subject_id","purpose","input_revision","submission_revision") REFERENCES "public"."identity_review_submission"("id","tax_filing_case_id","taxpayer_subject_id","purpose","input_revision","submission_revision") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_decision" ADD CONSTRAINT "identity_review_decision_claim_fk" FOREIGN KEY ("claim_id","submission_id","reviewer_user_id","reviewer_grant_id") REFERENCES "public"."identity_review_claim"("id","submission_id","reviewer_user_id","reviewer_grant_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_decision" ADD CONSTRAINT "identity_review_decision_grant_fk" FOREIGN KEY ("reviewer_grant_id","reviewer_user_id","reviewer_membership_revision") REFERENCES "public"."identity_review_reviewer_grant"("id","user_id","membership_revision") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_command" ADD CONSTRAINT "identity_review_command_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_event" ADD CONSTRAINT "identity_review_event_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_event" ADD CONSTRAINT "identity_review_event_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_review_event" ADD CONSTRAINT "identity_review_event_subject_fk" FOREIGN KEY ("taxpayer_subject_id","tax_filing_case_id") REFERENCES "public"."identity_review_subject"("id","tax_filing_case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_review_subject_account_uq" ON "identity_review_subject" USING btree ("tax_filing_case_id","taxpayer_user_id","purpose") WHERE "identity_review_subject"."taxpayer_user_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "identity_review_subject_case_ix" ON "identity_review_subject" USING btree ("tax_filing_case_id","id");
--> statement-breakpoint
CREATE INDEX "identity_review_case_association_user_ix" ON "identity_review_case_association" USING btree ("user_id","tax_filing_case_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_review_evidence_artifact_uq" ON "identity_review_evidence_version" USING btree ("taxpayer_subject_id","input_revision","artifact_id","artifact_version");
--> statement-breakpoint
CREATE INDEX "identity_review_submission_queue_ix" ON "identity_review_submission" USING btree ("submitted_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_review_reviewer_grant_active_uq" ON "identity_review_reviewer_grant" USING btree ("user_id") WHERE "identity_review_reviewer_grant"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_review_claim_active_uq" ON "identity_review_claim" USING btree ("submission_id") WHERE "identity_review_claim"."ended_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "identity_review_claim_reviewer_ix" ON "identity_review_claim" USING btree ("reviewer_user_id","claimed_at","id");
--> statement-breakpoint
CREATE INDEX "identity_review_decision_subject_ix" ON "identity_review_decision" USING btree ("taxpayer_subject_id","created_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_review_event_request_uq" ON "identity_review_event" USING btree ("actor_user_id","request_id","action","resource_id");
--> statement-breakpoint
CREATE INDEX "identity_review_event_case_ix" ON "identity_review_event" USING btree ("tax_filing_case_id","created_at","id");

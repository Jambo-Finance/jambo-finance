-- C2 identity-review schema DRAFT, November 9, 2026.
-- Not registered in the migration journal or schema barrel; never applied here.
-- No grants, bootstrap, real ID collection, custody adapter or signing authority.
-- Matches apps/web/src/database/identity-review.ts. Name/DOB/file collection must
-- remain disabled until the custody, retention and file-safety contract is active,
-- including collection into pending/quarantine storage.
-- Append-only inputs, submissions, decisions, commands, associations and events
-- need INSERT/SELECT-only application rights when separately reviewed/activated.
-- Trusted services own the documented user/session/grant/case lock protocol and
-- must recheck Admin/reviewer eligibility, all own-case associations, exact scope,
-- current revisions, custody gates and session deadlines before completion.

CREATE TABLE "identity_review_subject" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tax_filing_case_id" uuid NOT NULL REFERENCES "public"."tax_filing_case"("id") ON DELETE RESTRICT,
  "purpose" text DEFAULT 'document_collection' NOT NULL,
  "taxpayer_user_id" text REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "current_input_revision" integer DEFAULT 0 NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "created_by_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "created_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "identity_review_subject_case_uq" UNIQUE ("id", "tax_filing_case_id"),
  CONSTRAINT "identity_review_subject_scope_uq" UNIQUE ("id", "tax_filing_case_id", "purpose"),
  CONSTRAINT "identity_review_subject_purpose_ck" CHECK ("purpose" = 'document_collection'),
  CONSTRAINT "identity_review_subject_revision_ck" CHECK ("current_input_revision" >= 0 AND "revision" > 0),
  CONSTRAINT "identity_review_subject_time_ck" CHECK (isfinite("created_at") AND isfinite("updated_at") AND "updated_at" >= "created_at")
);
CREATE UNIQUE INDEX "identity_review_subject_account_uq"
  ON "identity_review_subject" ("tax_filing_case_id", "taxpayer_user_id", "purpose")
  WHERE "taxpayer_user_id" IS NOT NULL;
CREATE INDEX "identity_review_subject_case_ix" ON "identity_review_subject" ("tax_filing_case_id", "id");

-- Retained conflict records are never revoked/deleted to enable self-approval.
-- Case creator/client access are also rechecked independently by the service.
CREATE TABLE "identity_review_case_association" (
  "tax_filing_case_id" uuid NOT NULL REFERENCES "public"."tax_filing_case"("id") ON DELETE RESTRICT,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "kind" text NOT NULL,
  "recorded_by_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "created_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "identity_review_case_association_pk" PRIMARY KEY ("tax_filing_case_id", "user_id", "kind"),
  CONSTRAINT "identity_review_case_association_kind_ck" CHECK ("kind" IN ('creator', 'client', 'taxpayer')),
  CONSTRAINT "identity_review_case_association_time_ck" CHECK (isfinite("created_at"))
);
CREATE INDEX "identity_review_case_association_user_ix" ON "identity_review_case_association" ("user_id", "tax_filing_case_id");

CREATE TABLE "identity_review_input" (
  "taxpayer_subject_id" uuid NOT NULL,
  "tax_filing_case_id" uuid NOT NULL,
  "purpose" text DEFAULT 'document_collection' NOT NULL,
  "input_revision" integer NOT NULL,
  "legal_name" text NOT NULL,
  "date_of_birth" date NOT NULL,
  "created_by_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "created_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "identity_review_input_pk" PRIMARY KEY ("taxpayer_subject_id", "input_revision"),
  CONSTRAINT "identity_review_input_scope_uq" UNIQUE ("tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision"),
  CONSTRAINT "identity_review_input_subject_fk" FOREIGN KEY ("taxpayer_subject_id", "tax_filing_case_id", "purpose")
    REFERENCES "identity_review_subject" ("id", "tax_filing_case_id", "purpose") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_input_purpose_ck" CHECK ("purpose" = 'document_collection'),
  CONSTRAINT "identity_review_input_revision_ck" CHECK ("input_revision" > 0),
  CONSTRAINT "identity_review_input_name_ck" CHECK ("legal_name" ~ '[^[:space:]]'
    AND "legal_name" !~ '[[:cntrl:]]' AND octet_length("legal_name") <= 1024),
  CONSTRAINT "identity_review_input_birth_date_ck" CHECK (isfinite("date_of_birth")
    AND "date_of_birth" BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  CONSTRAINT "identity_review_input_time_ck" CHECK (isfinite("created_at"))
);

-- Opaque custody artifact/version only: no storage key, URL, ID number or bytes.
-- File metadata is supplied by the trusted inspection port, not a browser claim.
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
  "created_by_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "created_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "identity_review_evidence_scope_uq" UNIQUE ("id", "tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision", "policy_version"),
  CONSTRAINT "identity_review_evidence_input_fk" FOREIGN KEY ("tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision")
    REFERENCES "identity_review_input" ("tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_evidence_purpose_ck" CHECK ("purpose" = 'document_collection'),
  CONSTRAINT "identity_review_evidence_revision_ck" CHECK ("input_revision" > 0 AND "revision" > 0),
  CONSTRAINT "identity_review_evidence_version_ck" CHECK ("artifact_version" ~ '[^[:space:]]'
    AND "artifact_version" !~ '[[:cntrl:]]' AND octet_length("artifact_version") <= 1024
    AND "policy_version" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  CONSTRAINT "identity_review_evidence_file_ck" CHECK ("sha256" ~ '^[0-9a-f]{64}$'
    AND "content_type" ~ '^[a-z0-9][a-z0-9.+-]{0,126}/[a-z0-9][a-z0-9.+-]{0,126}$'
    AND "size_bytes" BETWEEN 1 AND 9007199254740991),
  CONSTRAINT "identity_review_evidence_states_ck" CHECK ("custody_state" IN ('pending', 'active', 'unavailable')
    AND "retention_state" IN ('pending', 'active', 'expired')
    AND "safety_state" IN ('pending', 'safe', 'rejected', 'unavailable')),
  CONSTRAINT "identity_review_evidence_time_ck" CHECK (isfinite("created_at") AND isfinite("updated_at") AND "updated_at" >= "created_at")
);
CREATE UNIQUE INDEX "identity_review_evidence_artifact_uq"
  ON "identity_review_evidence_version" ("taxpayer_subject_id", "input_revision", "artifact_id", "artifact_version");

CREATE TABLE "identity_review_submission" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tax_filing_case_id" uuid NOT NULL,
  "taxpayer_subject_id" uuid NOT NULL,
  "purpose" text DEFAULT 'document_collection' NOT NULL,
  "input_revision" integer NOT NULL,
  "submission_revision" integer NOT NULL,
  "evidence_version_id" uuid NOT NULL,
  "policy_version" text NOT NULL,
  "submitted_by_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "submitted_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "identity_review_submission_revision_uq" UNIQUE ("taxpayer_subject_id", "submission_revision"),
  CONSTRAINT "identity_review_submission_claim_uq" UNIQUE ("id", "submission_revision", "input_revision"),
  CONSTRAINT "identity_review_submission_scope_uq" UNIQUE ("id", "tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision", "submission_revision"),
  CONSTRAINT "identity_review_submission_evidence_fk" FOREIGN KEY ("evidence_version_id", "tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision", "policy_version")
    REFERENCES "identity_review_evidence_version" ("id", "tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision", "policy_version") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_submission_purpose_ck" CHECK ("purpose" = 'document_collection'),
  CONSTRAINT "identity_review_submission_revision_ck" CHECK ("input_revision" > 0 AND "submission_revision" > 0),
  CONSTRAINT "identity_review_submission_policy_ck" CHECK ("policy_version" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  CONSTRAINT "identity_review_submission_time_ck" CHECK (isfinite("submitted_at"))
);
CREATE INDEX "identity_review_submission_queue_ix" ON "identity_review_submission" ("submitted_at", "id");

CREATE TABLE "identity_review_reviewer_grant" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "membership_revision" integer NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "granted_by_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "granted_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  "revoked_at" timestamptz,
  "revoked_by_user_id" text REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "revocation_reason" text,
  CONSTRAINT "identity_review_reviewer_grant_user_uq" UNIQUE ("id", "user_id"),
  CONSTRAINT "identity_review_reviewer_grant_member_uq" UNIQUE ("id", "user_id", "membership_revision"),
  CONSTRAINT "identity_review_reviewer_grant_revision_ck" CHECK ("membership_revision" > 0 AND "revision" > 0),
  CONSTRAINT "identity_review_reviewer_grant_revocation_ck" CHECK (("revoked_at" IS NULL
    AND "revoked_by_user_id" IS NULL AND "revocation_reason" IS NULL)
    OR ("revoked_at" IS NOT NULL AND "revoked_by_user_id" IS NOT NULL AND "revocation_reason" IS NOT NULL
      AND isfinite("revoked_at") AND "revoked_at" >= "granted_at" AND "revocation_reason" ~ '[^[:space:]]'
      AND octet_length("revocation_reason") <= 1024)),
  CONSTRAINT "identity_review_reviewer_grant_time_ck" CHECK (isfinite("granted_at"))
);
CREATE UNIQUE INDEX "identity_review_reviewer_grant_active_uq"
  ON "identity_review_reviewer_grant" ("user_id") WHERE "revoked_at" IS NULL;

CREATE TABLE "identity_review_claim" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "submission_id" uuid NOT NULL,
  "submission_revision" integer NOT NULL,
  "input_revision" integer NOT NULL,
  "reviewer_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "reviewer_grant_id" uuid NOT NULL,
  "reviewer_grant_revision" integer NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "claimed_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  "ended_at" timestamptz,
  "ended_by_user_id" text REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "end_reason" text,
  CONSTRAINT "identity_review_claim_decision_uq" UNIQUE ("id", "submission_id", "reviewer_user_id", "reviewer_grant_id"),
  CONSTRAINT "identity_review_claim_submission_fk" FOREIGN KEY ("submission_id", "submission_revision", "input_revision")
    REFERENCES "identity_review_submission" ("id", "submission_revision", "input_revision") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_claim_grant_fk" FOREIGN KEY ("reviewer_grant_id", "reviewer_user_id")
    REFERENCES "identity_review_reviewer_grant" ("id", "user_id") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_claim_revision_ck" CHECK ("input_revision" > 0 AND "submission_revision" > 0
    AND "reviewer_grant_revision" > 0 AND "revision" > 0),
  CONSTRAINT "identity_review_claim_end_ck" CHECK (("ended_at" IS NULL AND "ended_by_user_id" IS NULL AND "end_reason" IS NULL)
    OR ("ended_at" IS NOT NULL AND "ended_by_user_id" IS NOT NULL AND "end_reason" IS NOT NULL
      AND "end_reason" IN ('released', 'decided', 'superseded') AND isfinite("ended_at") AND "ended_at" >= "claimed_at")),
  CONSTRAINT "identity_review_claim_time_ck" CHECK (isfinite("claimed_at"))
);
CREATE UNIQUE INDEX "identity_review_claim_active_uq" ON "identity_review_claim" ("submission_id") WHERE "ended_at" IS NULL;
CREATE INDEX "identity_review_claim_reviewer_ix" ON "identity_review_claim" ("reviewer_user_id", "claimed_at", "id");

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
  "reviewer_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "reviewer_grant_id" uuid NOT NULL,
  "reviewer_grant_revision" integer NOT NULL,
  "reviewer_membership_revision" integer NOT NULL,
  "outcome" text NOT NULL,
  "government_photo_id_current" boolean,
  "name_and_date_of_birth_match" boolean,
  "client_message" text,
  "request_id" uuid NOT NULL,
  "created_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "identity_review_decision_submission_uq" UNIQUE ("submission_id"),
  CONSTRAINT "identity_review_decision_request_uq" UNIQUE ("reviewer_user_id", "request_id"),
  CONSTRAINT "identity_review_decision_submission_fk" FOREIGN KEY ("submission_id", "tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision", "submission_revision")
    REFERENCES "identity_review_submission" ("id", "tax_filing_case_id", "taxpayer_subject_id", "purpose", "input_revision", "submission_revision") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_decision_claim_fk" FOREIGN KEY ("claim_id", "submission_id", "reviewer_user_id", "reviewer_grant_id")
    REFERENCES "identity_review_claim" ("id", "submission_id", "reviewer_user_id", "reviewer_grant_id") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_decision_grant_fk" FOREIGN KEY ("reviewer_grant_id", "reviewer_user_id", "reviewer_membership_revision")
    REFERENCES "identity_review_reviewer_grant" ("id", "user_id", "membership_revision") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_decision_purpose_ck" CHECK ("purpose" = 'document_collection'),
  CONSTRAINT "identity_review_decision_revision_ck" CHECK ("submission_revision" > 0 AND "input_revision" > 0
    AND "claim_revision" > 0 AND "reviewer_grant_revision" > 0 AND "reviewer_membership_revision" > 0),
  CONSTRAINT "identity_review_decision_outcome_ck" CHECK ("outcome" IN ('approved', 'changes-requested')
    AND ("outcome" <> 'changes-requested' OR "client_message" IS NOT NULL)),
  CONSTRAINT "identity_review_decision_approval_ck" CHECK ("outcome" <> 'approved'
    OR ("government_photo_id_current" IS TRUE AND "name_and_date_of_birth_match" IS TRUE)),
  CONSTRAINT "identity_review_decision_message_ck" CHECK ("client_message" IS NULL
    OR ("client_message" ~ '[^[:space:]]' AND octet_length("client_message") <= 1024)),
  CONSTRAINT "identity_review_decision_time_ck" CHECK (isfinite("created_at"))
);
CREATE INDEX "identity_review_decision_subject_ix" ON "identity_review_decision" ("taxpayer_subject_id", "created_at", "id");

CREATE TABLE "identity_review_command" (
  "actor_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "request_id" uuid NOT NULL,
  "operation" text NOT NULL,
  "payload_hash" text NOT NULL,
  "result_resource_id" uuid NOT NULL,
  "result_revision" integer NOT NULL,
  "created_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "identity_review_command_pk" PRIMARY KEY ("actor_user_id", "request_id"),
  CONSTRAINT "identity_review_command_operation_ck" CHECK ("operation" IN ('bind-self', 'submit', 'claim', 'release-claim', 'decide')),
  CONSTRAINT "identity_review_command_hash_ck" CHECK ("payload_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "identity_review_command_revision_ck" CHECK ("result_revision" > 0),
  CONSTRAINT "identity_review_command_time_ck" CHECK (isfinite("created_at"))
);

-- User/session-backed metadata only; no new shared audit action/constraint.
CREATE TABLE "identity_review_event" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "actor_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE RESTRICT,
  "actor_session_id" text NOT NULL,
  "request_id" uuid NOT NULL,
  "action" text NOT NULL,
  "tax_filing_case_id" uuid REFERENCES "public"."tax_filing_case"("id") ON DELETE RESTRICT,
  "taxpayer_subject_id" uuid,
  "resource_id" uuid NOT NULL,
  "previous_revision" integer,
  "revision" integer NOT NULL,
  "created_at" timestamptz DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "identity_review_event_subject_fk" FOREIGN KEY ("taxpayer_subject_id", "tax_filing_case_id")
    REFERENCES "identity_review_subject" ("id", "tax_filing_case_id") ON DELETE RESTRICT,
  CONSTRAINT "identity_review_event_session_ck" CHECK ("actor_session_id" ~ '[^[:space:]]' AND octet_length("actor_session_id") <= 512),
  CONSTRAINT "identity_review_event_action_ck" CHECK ("action" IN ('subject.bound', 'case.associated', 'input.revised',
    'evidence.recorded', 'evidence.state_changed', 'submission.created', 'review.claimed',
    'review.released', 'review.decided', 'reviewer.granted', 'reviewer.revoked')),
  CONSTRAINT "identity_review_event_scope_ck" CHECK (("action" IN ('reviewer.granted', 'reviewer.revoked')
    AND "tax_filing_case_id" IS NULL AND "taxpayer_subject_id" IS NULL)
    OR ("action" = 'case.associated' AND "tax_filing_case_id" IS NOT NULL AND "taxpayer_subject_id" IS NULL)
    OR ("action" NOT IN ('reviewer.granted', 'reviewer.revoked', 'case.associated')
      AND "tax_filing_case_id" IS NOT NULL AND "taxpayer_subject_id" IS NOT NULL)),
  CONSTRAINT "identity_review_event_revision_ck" CHECK ("revision" > 0 AND ("previous_revision" IS NULL OR "previous_revision" > 0)),
  CONSTRAINT "identity_review_event_time_ck" CHECK (isfinite("created_at"))
);
CREATE UNIQUE INDEX "identity_review_event_request_uq" ON "identity_review_event" ("actor_user_id", "request_id", "action", "resource_id");
CREATE INDEX "identity_review_event_case_ix" ON "identity_review_event" ("tax_filing_case_id", "created_at", "id");

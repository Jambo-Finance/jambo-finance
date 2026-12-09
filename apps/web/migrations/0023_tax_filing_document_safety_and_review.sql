-- Additive document safety and preparation only. Existing workspace/password-reset constraints are unchanged.
CREATE TABLE "tax_filing_preparation_access_review" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"scope_key" text NOT NULL,
	"reference" text NOT NULL,
	"worksite" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"approved_at" timestamp with time zone,
	"approved_by_user_id" text,
	"approved_by_session_id" text,
	"approval_request_id" uuid,
	CONSTRAINT "preparation_access_review_revision_ck" CHECK ("tax_filing_preparation_access_review"."membership_revision" > 0),
	CONSTRAINT "preparation_access_review_evidence_ck" CHECK (
    octet_length("tax_filing_preparation_access_review"."scope_key") BETWEEN 1 AND 128 AND "tax_filing_preparation_access_review"."scope_key" ~ '[^[:space:]]'
    AND octet_length("tax_filing_preparation_access_review"."reference") BETWEEN 1 AND 128 AND "tax_filing_preparation_access_review"."reference" ~ '[^[:space:]]'
    AND octet_length("tax_filing_preparation_access_review"."worksite") BETWEEN 1 AND 256 AND "tax_filing_preparation_access_review"."worksite" ~ '[^[:space:]]'
    AND isfinite("tax_filing_preparation_access_review"."expires_at")),
	CONSTRAINT "preparation_access_review_approval_ck" CHECK (
    ("tax_filing_preparation_access_review"."approved_at" IS NULL AND "tax_filing_preparation_access_review"."approved_by_user_id" IS NULL
      AND "tax_filing_preparation_access_review"."approved_by_session_id" IS NULL AND "tax_filing_preparation_access_review"."approval_request_id" IS NULL)
    OR ("tax_filing_preparation_access_review"."approved_at" IS NOT NULL AND isfinite("tax_filing_preparation_access_review"."approved_at") AND "tax_filing_preparation_access_review"."approved_at" < "tax_filing_preparation_access_review"."expires_at"
      AND "tax_filing_preparation_access_review"."approved_by_user_id" IS NOT NULL AND "tax_filing_preparation_access_review"."approved_by_user_id" <> "tax_filing_preparation_access_review"."user_id"
      AND "tax_filing_preparation_access_review"."approved_by_session_id" IS NOT NULL AND "tax_filing_preparation_access_review"."approved_by_session_id" ~ '[^[:space:]]'
      AND "tax_filing_preparation_access_review"."approval_request_id" IS NOT NULL))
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
CREATE TABLE "tax_filing_preparation_fact_review" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"form_key" text NOT NULL,
	"person" text NOT NULL,
	"source_id" text NOT NULL,
	"form_number" integer NOT NULL,
	"submission_id" uuid NOT NULL,
	"source_token" text NOT NULL,
	"source_snapshot" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"previous_revision" integer NOT NULL,
	"action" text NOT NULL,
	"observations" jsonb NOT NULL,
	"correction_reason" text,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"assignment_id" uuid NOT NULL,
	"qualification_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"policy_version" text NOT NULL,
	"request_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"result" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "preparation_fact_review_revision_ck" CHECK ("tax_filing_preparation_fact_review"."previous_revision" >= 0
    AND "tax_filing_preparation_fact_review"."revision" = "tax_filing_preparation_fact_review"."previous_revision" + 1 AND "tax_filing_preparation_fact_review"."membership_revision" > 0),
	CONSTRAINT "preparation_fact_review_scope_ck" CHECK ("tax_filing_preparation_fact_review"."person" = 'primary' AND "tax_filing_preparation_fact_review"."form_number" = 1
    AND octet_length("tax_filing_preparation_fact_review"."source_id") BETWEEN 1 AND 256 AND "tax_filing_preparation_fact_review"."source_id" ~ '[^[:space:]]'),
	CONSTRAINT "preparation_fact_review_hash_ck" CHECK ("tax_filing_preparation_fact_review"."form_key" ~ '^[0-9a-f]{64}$'
    AND "tax_filing_preparation_fact_review"."source_token" ~ '^[0-9a-f]{64}$' AND "tax_filing_preparation_fact_review"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "preparation_fact_review_action_ck" CHECK ("tax_filing_preparation_fact_review"."action" IN ('check','correct','approve')
    AND (("tax_filing_preparation_fact_review"."action" = 'correct' AND "tax_filing_preparation_fact_review"."correction_reason" IS NOT NULL
      AND octet_length("tax_filing_preparation_fact_review"."correction_reason") BETWEEN 1 AND 1024 AND "tax_filing_preparation_fact_review"."correction_reason" ~ '[^[:space:]]')
      OR ("tax_filing_preparation_fact_review"."action" <> 'correct' AND "tax_filing_preparation_fact_review"."correction_reason" IS NULL))),
	CONSTRAINT "preparation_fact_review_evidence_ck" CHECK (jsonb_typeof("tax_filing_preparation_fact_review"."source_snapshot") = 'object'
    AND jsonb_typeof("tax_filing_preparation_fact_review"."observations") = 'object' AND jsonb_typeof("tax_filing_preparation_fact_review"."result") = 'object'
    AND octet_length("tax_filing_preparation_fact_review"."source_snapshot"::text) <= 32768 AND octet_length("tax_filing_preparation_fact_review"."observations"::text) <= 16384
    AND octet_length("tax_filing_preparation_fact_review"."result"::text) <= 65536),
	CONSTRAINT "preparation_fact_review_actor_ck" CHECK (octet_length("tax_filing_preparation_fact_review"."actor_session_id") BETWEEN 1 AND 256
    AND "tax_filing_preparation_fact_review"."actor_session_id" ~ '[^[:space:]]' AND octet_length("tax_filing_preparation_fact_review"."policy_version") BETWEEN 1 AND 128
    AND "tax_filing_preparation_fact_review"."policy_version" ~ '[^[:space:]]' AND isfinite("tax_filing_preparation_fact_review"."occurred_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_preparation_fact_review_grant" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"reviewer_user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"person" text NOT NULL,
	"source_id" text NOT NULL,
	"form_number" integer NOT NULL,
	"can_record" boolean DEFAULT false NOT NULL,
	"can_correct" boolean DEFAULT false NOT NULL,
	"can_approve" boolean DEFAULT false NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"grant_reason" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"revocation_reason" text,
	CONSTRAINT "preparation_fact_grant_scope_ck" CHECK ("tax_filing_preparation_fact_review_grant"."membership_revision" > 0 AND "tax_filing_preparation_fact_review_grant"."person" = 'primary'
    AND "tax_filing_preparation_fact_review_grant"."form_number" = 1 AND octet_length("tax_filing_preparation_fact_review_grant"."source_id") BETWEEN 1 AND 256 AND "tax_filing_preparation_fact_review_grant"."source_id" ~ '[^[:space:]]'
    AND ("tax_filing_preparation_fact_review_grant"."can_record" OR "tax_filing_preparation_fact_review_grant"."can_correct" OR "tax_filing_preparation_fact_review_grant"."can_approve")),
	CONSTRAINT "preparation_fact_grant_time_ck" CHECK (isfinite("tax_filing_preparation_fact_review_grant"."granted_at") AND isfinite("tax_filing_preparation_fact_review_grant"."expires_at")
    AND "tax_filing_preparation_fact_review_grant"."expires_at" > "tax_filing_preparation_fact_review_grant"."granted_at"),
	CONSTRAINT "preparation_fact_grant_reason_ck" CHECK (octet_length("tax_filing_preparation_fact_review_grant"."grant_reason") BETWEEN 1 AND 1024
    AND "tax_filing_preparation_fact_review_grant"."grant_reason" ~ '[^[:space:]]'),
	CONSTRAINT "preparation_fact_grant_revoke_ck" CHECK ((
    "tax_filing_preparation_fact_review_grant"."revoked_at" IS NULL AND "tax_filing_preparation_fact_review_grant"."revoked_by_user_id" IS NULL AND "tax_filing_preparation_fact_review_grant"."revocation_reason" IS NULL
  ) OR (
    "tax_filing_preparation_fact_review_grant"."revoked_at" IS NOT NULL AND isfinite("tax_filing_preparation_fact_review_grant"."revoked_at") AND "tax_filing_preparation_fact_review_grant"."revoked_at" >= "tax_filing_preparation_fact_review_grant"."granted_at"
    AND "tax_filing_preparation_fact_review_grant"."revoked_by_user_id" IS NOT NULL AND "tax_filing_preparation_fact_review_grant"."revocation_reason" IS NOT NULL
    AND octet_length("tax_filing_preparation_fact_review_grant"."revocation_reason") BETWEEN 1 AND 1024 AND "tax_filing_preparation_fact_review_grant"."revocation_reason" ~ '[^[:space:]]'
  ))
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
CREATE TABLE "tax_filing_case_document_current" (
	"tax_filing_case_id" uuid NOT NULL,
	"document_id" text NOT NULL,
	"version_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "document_current_pk" PRIMARY KEY("tax_filing_case_id","document_id"),
	CONSTRAINT "document_current_revision_ck" CHECK ("tax_filing_case_document_current"."revision" > 0),
	CONSTRAINT "document_current_time_ck" CHECK (isfinite("tax_filing_case_document_current"."updated_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_document_preview_grant" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"purpose" text NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"grant_reason" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"revocation_reason" text,
	CONSTRAINT "document_preview_membership_ck" CHECK ("tax_filing_case_document_preview_grant"."membership_revision" > 0),
	CONSTRAINT "document_preview_purpose_ck" CHECK ("tax_filing_case_document_preview_grant"."purpose" = 'preview'),
	CONSTRAINT "document_preview_reason_ck" CHECK (octet_length("tax_filing_case_document_preview_grant"."grant_reason") BETWEEN 1 AND 1024
    AND "tax_filing_case_document_preview_grant"."grant_reason" ~ '[^[:space:]]'),
	CONSTRAINT "document_preview_time_ck" CHECK (isfinite("tax_filing_case_document_preview_grant"."granted_at") AND isfinite("tax_filing_case_document_preview_grant"."expires_at")
    AND "tax_filing_case_document_preview_grant"."expires_at" > "tax_filing_case_document_preview_grant"."granted_at"),
	CONSTRAINT "document_preview_revocation_ck" CHECK ((
    "tax_filing_case_document_preview_grant"."revoked_at" IS NULL AND "tax_filing_case_document_preview_grant"."revoked_by_user_id" IS NULL AND "tax_filing_case_document_preview_grant"."revocation_reason" IS NULL
  ) OR (
    "tax_filing_case_document_preview_grant"."revoked_at" IS NOT NULL AND "tax_filing_case_document_preview_grant"."revoked_by_user_id" IS NOT NULL AND "tax_filing_case_document_preview_grant"."revocation_reason" IS NOT NULL
    AND isfinite("tax_filing_case_document_preview_grant"."revoked_at") AND "tax_filing_case_document_preview_grant"."revoked_at" >= "tax_filing_case_document_preview_grant"."granted_at"
    AND octet_length("tax_filing_case_document_preview_grant"."revocation_reason") BETWEEN 1 AND 1024 AND "tax_filing_case_document_preview_grant"."revocation_reason" ~ '[^[:space:]]'
  ))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_document_processing_attempt" (
	"id" uuid PRIMARY KEY NOT NULL,
	"version_id" uuid NOT NULL,
	"source_sha256" text NOT NULL,
	"source_binding_sha256" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"policy_sha256" text NOT NULL,
	"processor_id" text NOT NULL,
	"lease_token" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	CONSTRAINT "document_attempt_number_ck" CHECK ("tax_filing_case_document_processing_attempt"."attempt_number" BETWEEN 1 AND 3),
	CONSTRAINT "document_attempt_hashes_ck" CHECK ("tax_filing_case_document_processing_attempt"."source_sha256" ~ '^[0-9a-f]{64}$'
    AND "tax_filing_case_document_processing_attempt"."source_binding_sha256" ~ '^[0-9a-f]{64}$' AND "tax_filing_case_document_processing_attempt"."policy_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "document_attempt_processor_ck" CHECK (octet_length("tax_filing_case_document_processing_attempt"."processor_id") BETWEEN 1 AND 128
    AND "tax_filing_case_document_processing_attempt"."processor_id" !~ '[[:cntrl:][:space:]]'),
	CONSTRAINT "document_attempt_time_ck" CHECK (isfinite("tax_filing_case_document_processing_attempt"."started_at") AND isfinite("tax_filing_case_document_processing_attempt"."deadline_at")
    AND "tax_filing_case_document_processing_attempt"."deadline_at" > "tax_filing_case_document_processing_attempt"."started_at")
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_document_processing_result" (
	"attempt_id" uuid PRIMARY KEY NOT NULL,
	"version_id" uuid NOT NULL,
	"source_sha256" text NOT NULL,
	"source_binding_sha256" text NOT NULL,
	"policy_sha256" text NOT NULL,
	"processor_id" text NOT NULL,
	"lease_token" uuid NOT NULL,
	"outcome" text NOT NULL,
	"reason" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"provenance" jsonb NOT NULL,
	"derivative_manifest" jsonb NOT NULL,
	CONSTRAINT "document_result_outcome_ck" CHECK ("tax_filing_case_document_processing_result"."outcome" IN ('safe','blocked','failed')),
	CONSTRAINT "document_result_reason_ck" CHECK (octet_length("tax_filing_case_document_processing_result"."reason") BETWEEN 1 AND 128
    AND "tax_filing_case_document_processing_result"."reason" !~ '[[:cntrl:][:space:]]'),
	CONSTRAINT "document_result_time_ck" CHECK (isfinite("tax_filing_case_document_processing_result"."checked_at") AND isfinite("tax_filing_case_document_processing_result"."valid_until")
    AND "tax_filing_case_document_processing_result"."valid_until" > "tax_filing_case_document_processing_result"."checked_at" AND "tax_filing_case_document_processing_result"."valid_until" <= "tax_filing_case_document_processing_result"."checked_at" + interval '24 hours'),
	CONSTRAINT "document_result_provenance_ck" CHECK (jsonb_typeof("tax_filing_case_document_processing_result"."provenance") = 'object'
    AND octet_length("tax_filing_case_document_processing_result"."provenance"::text) BETWEEN 3 AND 65536),
	CONSTRAINT "document_result_derivative_ck" CHECK (jsonb_typeof("tax_filing_case_document_processing_result"."derivative_manifest") = 'array'
    AND octet_length("tax_filing_case_document_processing_result"."derivative_manifest"::text) <= 524288
    AND (("tax_filing_case_document_processing_result"."outcome" = 'safe' AND jsonb_array_length("tax_filing_case_document_processing_result"."derivative_manifest") > 0
      AND jsonb_path_query_array("tax_filing_case_document_processing_result"."derivative_manifest", '$[*] ? (@.type() == "object")') = "tax_filing_case_document_processing_result"."derivative_manifest")
      OR ("tax_filing_case_document_processing_result"."outcome" <> 'safe' AND "tax_filing_case_document_processing_result"."derivative_manifest" = '[]'::jsonb)))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_document_version" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"uploader_user_id" text NOT NULL,
	"upload_request_id" uuid NOT NULL,
	"document_id" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content_type" text NOT NULL,
	"source_binding_sha256" text NOT NULL,
	"policy_sha256" text NOT NULL,
	"source_metadata" jsonb NOT NULL,
	"receipt" jsonb NOT NULL,
	"storage_reference" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "document_version_document_ck" CHECK (octet_length("tax_filing_case_document_version"."document_id") BETWEEN 1 AND 256
    AND "tax_filing_case_document_version"."document_id" !~ '[[:cntrl:][:space:]]'),
	CONSTRAINT "document_version_hashes_ck" CHECK ("tax_filing_case_document_version"."sha256" ~ '^[0-9a-f]{64}$'
    AND "tax_filing_case_document_version"."source_binding_sha256" ~ '^[0-9a-f]{64}$' AND "tax_filing_case_document_version"."policy_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "document_version_size_ck" CHECK ("tax_filing_case_document_version"."size_bytes" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "document_version_content_type_ck" CHECK ("tax_filing_case_document_version"."content_type" IN ('application/pdf','image/jpeg','image/png')),
	CONSTRAINT "document_version_metadata_ck" CHECK (jsonb_typeof("tax_filing_case_document_version"."source_metadata") = 'object'
    AND octet_length("tax_filing_case_document_version"."source_metadata"::text) <= 16384
    AND "tax_filing_case_document_version"."source_metadata" ?& ARRAY['taxFilingCaseId','uploaderUserId','document','spousePersonBindingHash','replacesVersionId']
    AND ("tax_filing_case_document_version"."source_metadata" - ARRAY['taxFilingCaseId','uploaderUserId','document','spousePersonBindingHash','replacesVersionId']) = '{}'::jsonb
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'taxFilingCaseId') = 'string'
    AND "tax_filing_case_document_version"."source_metadata"->>'taxFilingCaseId' = "tax_filing_case_document_version"."tax_filing_case_id"::text
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'uploaderUserId') = 'string'
    AND "tax_filing_case_document_version"."source_metadata"->>'uploaderUserId' = "tax_filing_case_document_version"."uploader_user_id"
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'document') = 'object'
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'spousePersonBindingHash') IN ('null','string')
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'replacesVersionId') IN ('null','string')),
	CONSTRAINT "document_version_receipt_ck" CHECK (jsonb_typeof("tax_filing_case_document_version"."receipt") = 'object'
    AND octet_length("tax_filing_case_document_version"."receipt"::text) <= 4096
    AND "tax_filing_case_document_version"."receipt" ?& ARRAY['documentId','versionId','sha256','sizeBytes','state']
    AND jsonb_typeof("tax_filing_case_document_version"."receipt"->'documentId') = 'string'
    AND jsonb_typeof("tax_filing_case_document_version"."receipt"->'versionId') = 'string'
    AND jsonb_typeof("tax_filing_case_document_version"."receipt"->'sha256') = 'string'
    AND jsonb_typeof("tax_filing_case_document_version"."receipt"->'sizeBytes') = 'number'
    AND jsonb_typeof("tax_filing_case_document_version"."receipt"->'state') = 'string'
    AND "tax_filing_case_document_version"."receipt"->>'documentId' = "tax_filing_case_document_version"."document_id"
    AND "tax_filing_case_document_version"."receipt"->>'versionId' = "tax_filing_case_document_version"."id"::text
    AND "tax_filing_case_document_version"."receipt"->>'sha256' = "tax_filing_case_document_version"."sha256"
    AND "tax_filing_case_document_version"."receipt"->>'sizeBytes' = "tax_filing_case_document_version"."size_bytes"::text
    AND "tax_filing_case_document_version"."receipt"->>'state' = 'received'),
	CONSTRAINT "document_version_time_ck" CHECK (isfinite("tax_filing_case_document_version"."created_at"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_access_review_member_scope_uq" ON "tax_filing_preparation_access_review" USING btree ("user_id","membership_revision","scope_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_access_review_request_uq" ON "tax_filing_preparation_access_review" USING btree ("approved_by_user_id","approval_request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_fact_review_revision_uq" ON "tax_filing_preparation_fact_review" USING btree ("case_id","form_key","revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_fact_review_request_uq" ON "tax_filing_preparation_fact_review" USING btree ("actor_user_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_fact_grant_active_uq" ON "tax_filing_preparation_fact_review_grant" USING btree ("case_id","reviewer_user_id","person","source_id","form_number") WHERE "tax_filing_preparation_fact_review_grant"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_fact_grant_identity_uq" ON "tax_filing_preparation_fact_review_grant" USING btree ("id","case_id","reviewer_user_id","membership_revision","person","source_id","form_number");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_pickup_case_id_uq" ON "tax_filing_preparation_pickup" USING btree ("case_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_pickup_active_case_uq" ON "tax_filing_preparation_pickup" USING btree ("case_id") WHERE "tax_filing_preparation_pickup"."ended_at" IS NULL AND ("tax_filing_preparation_pickup"."state" = 'assigned' OR ("tax_filing_preparation_pickup"."state" = 'pending' AND "tax_filing_preparation_pickup"."source_assignment_id" IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_pickup_pending_transfer_uq" ON "tax_filing_preparation_pickup" USING btree ("case_id") WHERE "tax_filing_preparation_pickup"."state" = 'pending' AND "tax_filing_preparation_pickup"."source_assignment_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_pickup_active_worker_uq" ON "tax_filing_preparation_pickup" USING btree ("worker_id") WHERE "tax_filing_preparation_pickup"."state" IN ('pending', 'assigned') AND "tax_filing_preparation_pickup"."ended_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "document_preview_active_grant_uq" ON "tax_filing_case_document_preview_grant" USING btree ("tax_filing_case_id","version_id","user_id","purpose") WHERE "tax_filing_case_document_preview_grant"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "document_attempt_number_uq" ON "tax_filing_case_document_processing_attempt" USING btree ("version_id","attempt_number");
--> statement-breakpoint
CREATE UNIQUE INDEX "document_attempt_lease_uq" ON "tax_filing_case_document_processing_attempt" USING btree ("lease_token");
--> statement-breakpoint
CREATE UNIQUE INDEX "document_attempt_exact_uq" ON "tax_filing_case_document_processing_attempt" USING btree ("id","version_id","source_sha256","source_binding_sha256","policy_sha256","processor_id","lease_token");
--> statement-breakpoint
CREATE UNIQUE INDEX "document_version_upload_request_uq" ON "tax_filing_case_document_version" USING btree ("uploader_user_id","upload_request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "document_version_case_id_uq" ON "tax_filing_case_document_version" USING btree ("tax_filing_case_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "document_version_case_document_id_uq" ON "tax_filing_case_document_version" USING btree ("tax_filing_case_id","document_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "document_version_source_uq" ON "tax_filing_case_document_version" USING btree ("id","sha256","source_binding_sha256","policy_sha256");
--> statement-breakpoint
CREATE UNIQUE INDEX "document_version_storage_uq" ON "tax_filing_case_document_version" USING btree ("storage_reference");
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_access_review" ADD CONSTRAINT "tax_filing_preparation_access_review_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_access_review" ADD CONSTRAINT "tax_filing_preparation_access_review_approved_by_user_id_user_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "tax_filing_preparation_action_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "tax_filing_preparation_action_target_user_id_user_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "preparation_action_pickup_fk" FOREIGN KEY ("pickup_id") REFERENCES "public"."tax_filing_preparation_pickup"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "tax_filing_preparation_case_case_id_tax_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "tax_filing_preparation_case_primary_approver_id_user_id_fk" FOREIGN KEY ("primary_approver_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "tax_filing_preparation_case_backup_approver_id_user_id_fk" FOREIGN KEY ("backup_approver_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "tax_filing_preparation_case_operations_user_id_user_id_fk" FOREIGN KEY ("operations_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_contributor" ADD CONSTRAINT "tax_filing_preparation_contributor_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_contributor" ADD CONSTRAINT "preparation_contributor_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_preparation_case"("case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD CONSTRAINT "tax_filing_preparation_fact_review_case_id_tax_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD CONSTRAINT "tax_filing_preparation_fact_review_submission_id_tax_filing_case_guided_intake_handoff_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD CONSTRAINT "tax_filing_preparation_fact_review_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD CONSTRAINT "tax_filing_preparation_fact_review_qualification_id_tax_filing_preparation_access_review_id_fk" FOREIGN KEY ("qualification_id") REFERENCES "public"."tax_filing_preparation_access_review"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD CONSTRAINT "preparation_fact_review_assignment_fk" FOREIGN KEY ("case_id","assignment_id") REFERENCES "public"."tax_filing_preparation_pickup"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD CONSTRAINT "preparation_fact_review_grant_fk" FOREIGN KEY ("grant_id","case_id","actor_user_id","membership_revision","person","source_id","form_number") REFERENCES "public"."tax_filing_preparation_fact_review_grant"("id","case_id","reviewer_user_id","membership_revision","person","source_id","form_number") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review_grant" ADD CONSTRAINT "tax_filing_preparation_fact_review_grant_case_id_tax_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review_grant" ADD CONSTRAINT "tax_filing_preparation_fact_review_grant_reviewer_user_id_user_id_fk" FOREIGN KEY ("reviewer_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review_grant" ADD CONSTRAINT "tax_filing_preparation_fact_review_grant_granted_by_user_id_user_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review_grant" ADD CONSTRAINT "tax_filing_preparation_fact_review_grant_revoked_by_user_id_user_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_pickup" ADD CONSTRAINT "tax_filing_preparation_pickup_worker_id_user_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_pickup" ADD CONSTRAINT "tax_filing_preparation_pickup_approver_id_user_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_pickup" ADD CONSTRAINT "preparation_pickup_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_preparation_case"("case_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_pickup" ADD CONSTRAINT "preparation_pickup_source_assignment_fk" FOREIGN KEY ("case_id","source_assignment_id") REFERENCES "public"."tax_filing_preparation_pickup"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_worker" ADD CONSTRAINT "tax_filing_preparation_worker_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_current" ADD CONSTRAINT "document_current_version_fk" FOREIGN KEY ("tax_filing_case_id","document_id","version_id") REFERENCES "public"."tax_filing_case_document_version"("tax_filing_case_id","document_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_preview_grant" ADD CONSTRAINT "tax_filing_case_document_preview_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_preview_grant" ADD CONSTRAINT "tax_filing_case_document_preview_grant_granted_by_user_id_user_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_preview_grant" ADD CONSTRAINT "tax_filing_case_document_preview_grant_revoked_by_user_id_user_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_preview_grant" ADD CONSTRAINT "document_preview_version_fk" FOREIGN KEY ("tax_filing_case_id","version_id") REFERENCES "public"."tax_filing_case_document_version"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_processing_attempt" ADD CONSTRAINT "document_attempt_source_fk" FOREIGN KEY ("version_id","source_sha256","source_binding_sha256","policy_sha256") REFERENCES "public"."tax_filing_case_document_version"("id","sha256","source_binding_sha256","policy_sha256") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_processing_result" ADD CONSTRAINT "document_result_attempt_fk" FOREIGN KEY ("attempt_id","version_id","source_sha256","source_binding_sha256","policy_sha256","processor_id","lease_token") REFERENCES "public"."tax_filing_case_document_processing_attempt"("id","version_id","source_sha256","source_binding_sha256","policy_sha256","processor_id","lease_token") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_version" ADD CONSTRAINT "tax_filing_case_document_version_tax_filing_case_id_tax_filing_case_id_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_version" ADD CONSTRAINT "tax_filing_case_document_version_uploader_user_id_user_id_fk" FOREIGN KEY ("uploader_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "preparation_action_pickup_ix" ON "tax_filing_preparation_action" USING btree ("pickup_id","occurred_at","request_id");
--> statement-breakpoint
CREATE INDEX "preparation_case_available_ix" ON "tax_filing_preparation_case" USING btree ("scope_key","case_id") WHERE "tax_filing_preparation_case"."consent_current" AND "tax_filing_preparation_case"."readiness_current";
--> statement-breakpoint
CREATE INDEX "preparation_case_operations_ix" ON "tax_filing_preparation_case" USING btree ("operations_user_id","case_id");
--> statement-breakpoint
CREATE INDEX "preparation_fact_review_source_ix" ON "tax_filing_preparation_fact_review" USING btree ("case_id","submission_id","source_token","revision");
--> statement-breakpoint
CREATE INDEX "preparation_pickup_approvals_ix" ON "tax_filing_preparation_pickup" USING btree ("approver_id","requested_at","id") WHERE "tax_filing_preparation_pickup"."state" = 'pending';
--> statement-breakpoint
CREATE INDEX "preparation_pickup_worker_history_ix" ON "tax_filing_preparation_pickup" USING btree ("worker_id","requested_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "document_attempt_deadline_ix" ON "tax_filing_case_document_processing_attempt" USING btree ("deadline_at","id");
--> statement-breakpoint
CREATE INDEX "document_result_version_ix" ON "tax_filing_case_document_processing_result" USING btree ("version_id","checked_at","attempt_id");
--> statement-breakpoint
CREATE INDEX "document_version_case_ix" ON "tax_filing_case_document_version" USING btree ("tax_filing_case_id","created_at","id");

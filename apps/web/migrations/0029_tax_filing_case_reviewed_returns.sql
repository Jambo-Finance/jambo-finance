CREATE TABLE "tax_filing_case_reviewed_return_artifact" (
	"case_id" uuid NOT NULL,
	"source_submission_id" uuid NOT NULL,
	"prepared_package_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"artifact_version_id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content_type" text NOT NULL,
	"storage_locator" jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"retention_active" boolean DEFAULT false NOT NULL,
	CONSTRAINT "reviewed_return_artifact_kind_ck" CHECK ("tax_filing_case_reviewed_return_artifact"."kind" IN ('return-copy', 'form-8879')
    AND "tax_filing_case_reviewed_return_artifact"."content_type" = 'application/pdf'),
	CONSTRAINT "reviewed_return_artifact_hash_size_ck" CHECK ("tax_filing_case_reviewed_return_artifact"."sha256" ~ '^[0-9a-f]{64}$'
    AND "tax_filing_case_reviewed_return_artifact"."size_bytes" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "reviewed_return_artifact_locator_ck" CHECK (jsonb_typeof("tax_filing_case_reviewed_return_artifact"."storage_locator") = 'object'
    AND "tax_filing_case_reviewed_return_artifact"."storage_locator" <> '{}'::jsonb AND octet_length("tax_filing_case_reviewed_return_artifact"."storage_locator"::text) <= 16384),
	CONSTRAINT "reviewed_return_artifact_time_ck" CHECK (isfinite("tax_filing_case_reviewed_return_artifact"."checked_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_reviewed_return_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"scope" text NOT NULL,
	"membership_revision" integer,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	CONSTRAINT "reviewed_return_grant_scope_ck" CHECK (
    ("tax_filing_case_reviewed_return_grant"."scope" IN ('record', 'review') AND "tax_filing_case_reviewed_return_grant"."membership_revision" IS NOT NULL AND "tax_filing_case_reviewed_return_grant"."membership_revision" > 0)
    OR ("tax_filing_case_reviewed_return_grant"."scope" = 'client' AND "tax_filing_case_reviewed_return_grant"."membership_revision" IS NULL)),
	CONSTRAINT "reviewed_return_grant_time_ck" CHECK (isfinite("tax_filing_case_reviewed_return_grant"."granted_at") AND isfinite("tax_filing_case_reviewed_return_grant"."expires_at")
    AND "tax_filing_case_reviewed_return_grant"."expires_at" > "tax_filing_case_reviewed_return_grant"."granted_at"),
	CONSTRAINT "reviewed_return_grant_revoke_ck" CHECK (
    ("tax_filing_case_reviewed_return_grant"."revoked_at" IS NULL AND "tax_filing_case_reviewed_return_grant"."revoked_by_user_id" IS NULL)
    OR ("tax_filing_case_reviewed_return_grant"."revoked_at" IS NOT NULL AND "tax_filing_case_reviewed_return_grant"."revoked_by_user_id" IS NOT NULL
      AND isfinite("tax_filing_case_reviewed_return_grant"."revoked_at") AND "tax_filing_case_reviewed_return_grant"."revoked_at" >= "tax_filing_case_reviewed_return_grant"."granted_at"))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_reviewed_return_version" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"return_revision" integer NOT NULL,
	"source_submission_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"recorded_by_user_id" text NOT NULL,
	CONSTRAINT "reviewed_return_version_revision_ck" CHECK ("tax_filing_case_reviewed_return_version"."return_revision" > 0 AND isfinite("tax_filing_case_reviewed_return_version"."recorded_at")),
	CONSTRAINT "reviewed_return_version_snapshot_ck" CHECK (jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot") = 'object'
    AND octet_length("tax_filing_case_reviewed_return_version"."snapshot"::text) <= 524288
    AND "tax_filing_case_reviewed_return_version"."snapshot" ?& ARRAY['taxFilingCaseId','taxYear','returnVersionId','returnRevision','source','returnCopy','form8879','results','agreedPreparationFeeCents']
    AND ("tax_filing_case_reviewed_return_version"."snapshot" - ARRAY['taxFilingCaseId','taxYear','returnVersionId','returnRevision','source','returnCopy','form8879','results','agreedPreparationFeeCents']) = '{}'::jsonb
    AND "tax_filing_case_reviewed_return_version"."snapshot"->'taxFilingCaseId' = to_jsonb("tax_filing_case_reviewed_return_version"."case_id"::text)
    AND "tax_filing_case_reviewed_return_version"."snapshot"->'returnVersionId' = to_jsonb("tax_filing_case_reviewed_return_version"."id"::text)
    AND "tax_filing_case_reviewed_return_version"."snapshot"->'returnRevision' = to_jsonb("tax_filing_case_reviewed_return_version"."return_revision")
    AND jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot"->'taxYear') = 'number'
    AND jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot"->'returnCopy') IN ('null','object')
    AND jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot"->'form8879') IN ('null','object')
    AND jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot"->'results') = 'array'
    AND jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot"->'agreedPreparationFeeCents') IN ('null','number')
    AND jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot"->'source') = 'object'
    AND ("tax_filing_case_reviewed_return_version"."snapshot"->'source') ?& ARRAY['sourceSubmissionId','sourceReviewToken','sourceDocumentVersionIds']
    AND (("tax_filing_case_reviewed_return_version"."snapshot"->'source') - ARRAY['sourceSubmissionId','sourceReviewToken','sourceDocumentVersionIds']) = '{}'::jsonb
    AND "tax_filing_case_reviewed_return_version"."snapshot"->'source'->'sourceSubmissionId' = to_jsonb("tax_filing_case_reviewed_return_version"."source_submission_id"::text)
    AND jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot"->'source'->'sourceReviewToken') = 'string'
    AND "tax_filing_case_reviewed_return_version"."snapshot"->'source'->>'sourceReviewToken' ~ '^[0-9a-f]{64}$'
    AND jsonb_typeof("tax_filing_case_reviewed_return_version"."snapshot"->'source'->'sourceDocumentVersionIds') = 'array')
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_reviewed_return_event" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"action" text NOT NULL,
	"phase" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"reason" text,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"snapshot" jsonb NOT NULL,
	CONSTRAINT "reviewed_return_event_revision_ck" CHECK ("tax_filing_case_reviewed_return_event"."review_revision" > 0 AND isfinite("tax_filing_case_reviewed_return_event"."recorded_at")),
	CONSTRAINT "reviewed_return_event_actor_ck" CHECK ("tax_filing_case_reviewed_return_event"."actor_kind" IN ('staff','client')
    AND octet_length("tax_filing_case_reviewed_return_event"."actor_session_id") BETWEEN 1 AND 256 AND "tax_filing_case_reviewed_return_event"."actor_session_id" ~ '[^[:space:]]'
    AND "tax_filing_case_reviewed_return_event"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "reviewed_return_event_action_ck" CHECK (
    ("tax_filing_case_reviewed_return_event"."action" = 'record' AND "tax_filing_case_reviewed_return_event"."phase" = 'draft' AND "tax_filing_case_reviewed_return_event"."actor_kind" = 'staff')
    OR ("tax_filing_case_reviewed_return_event"."action" = 'submit-review' AND "tax_filing_case_reviewed_return_event"."phase" = 'in-review' AND "tax_filing_case_reviewed_return_event"."actor_kind" = 'staff')
    OR ("tax_filing_case_reviewed_return_event"."action" = 'approve' AND "tax_filing_case_reviewed_return_event"."phase" = 'approved' AND "tax_filing_case_reviewed_return_event"."actor_kind" = 'staff')
    OR ("tax_filing_case_reviewed_return_event"."action" = 'request-changes' AND "tax_filing_case_reviewed_return_event"."phase" = 'changes-requested')
    OR ("tax_filing_case_reviewed_return_event"."action" = 'decline' AND "tax_filing_case_reviewed_return_event"."phase" = 'declined' AND "tax_filing_case_reviewed_return_event"."actor_kind" = 'client')),
	CONSTRAINT "reviewed_return_event_reason_ck" CHECK (
    ("tax_filing_case_reviewed_return_event"."action" = 'request-changes' AND "tax_filing_case_reviewed_return_event"."reason" IS NOT NULL)
    OR ("tax_filing_case_reviewed_return_event"."action" = 'decline') OR ("tax_filing_case_reviewed_return_event"."action" IN ('record','submit-review','approve') AND "tax_filing_case_reviewed_return_event"."reason" IS NULL)),
	CONSTRAINT "reviewed_return_event_reason_text_ck" CHECK ("tax_filing_case_reviewed_return_event"."reason" IS NULL
    OR (octet_length("tax_filing_case_reviewed_return_event"."reason") BETWEEN 1 AND 1024 AND "tax_filing_case_reviewed_return_event"."reason" ~ '[^[:space:]]')),
	CONSTRAINT "reviewed_return_event_snapshot_ck" CHECK (jsonb_typeof("tax_filing_case_reviewed_return_event"."snapshot") = 'object'
    AND octet_length("tax_filing_case_reviewed_return_event"."snapshot"::text) <= 524288
    AND "tax_filing_case_reviewed_return_event"."snapshot" ?& ARRAY['taxFilingCaseId','taxYear','reviewRevision','phase','version','approval','lastEvent']
    AND ("tax_filing_case_reviewed_return_event"."snapshot" - ARRAY['taxFilingCaseId','taxYear','reviewRevision','phase','version','approval','lastEvent']) = '{}'::jsonb
    AND "tax_filing_case_reviewed_return_event"."snapshot"->'taxFilingCaseId' = to_jsonb("tax_filing_case_reviewed_return_event"."case_id"::text)
    AND "tax_filing_case_reviewed_return_event"."snapshot"->'reviewRevision' = to_jsonb("tax_filing_case_reviewed_return_event"."review_revision")
    AND "tax_filing_case_reviewed_return_event"."snapshot"->'phase' = to_jsonb("tax_filing_case_reviewed_return_event"."phase")
    AND jsonb_typeof("tax_filing_case_reviewed_return_event"."snapshot"->'taxYear') = 'number'
    AND jsonb_typeof("tax_filing_case_reviewed_return_event"."snapshot"->'version') = 'object'
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'version'->'taxFilingCaseId') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."case_id"::text)
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'version'->'returnVersionId') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."return_version_id"::text)
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'version'->'taxYear') IS NOT DISTINCT FROM ("tax_filing_case_reviewed_return_event"."snapshot"->'taxYear')
    AND jsonb_typeof("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent') = 'object'
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent') ?& ARRAY['eventId','requestId','taxFilingCaseId','returnVersionId','reviewRevision','action','phase','actorKind','actorUserId','reason','recordedAt']
    AND (("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent') - ARRAY['eventId','requestId','taxFilingCaseId','returnVersionId','reviewRevision','action','phase','actorKind','actorUserId','reason','recordedAt']) = '{}'::jsonb
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'eventId') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."id"::text)
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'requestId') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."request_id"::text)
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'taxFilingCaseId') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."case_id"::text)
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'returnVersionId') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."return_version_id"::text)
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'reviewRevision') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."review_revision")
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'action') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."action")
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'phase') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."phase")
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'actorKind') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."actor_kind")
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'actorUserId') IS NOT DISTINCT FROM to_jsonb("tax_filing_case_reviewed_return_event"."actor_user_id")
    AND ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'reason') IS NOT DISTINCT FROM COALESCE(to_jsonb("tax_filing_case_reviewed_return_event"."reason"), 'null'::jsonb)
    AND CASE WHEN jsonb_typeof("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->'recordedAt') = 'string'
      THEN ("tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent'->>'recordedAt')::timestamptz = "tax_filing_case_reviewed_return_event"."recorded_at" ELSE false END
    AND (("tax_filing_case_reviewed_return_event"."phase" = 'approved' AND "tax_filing_case_reviewed_return_event"."snapshot"->'approval' = "tax_filing_case_reviewed_return_event"."snapshot"->'lastEvent')
      OR ("tax_filing_case_reviewed_return_event"."phase" <> 'approved' AND "tax_filing_case_reviewed_return_event"."snapshot"->'approval' = 'null'::jsonb)))
);
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_artifact" ADD CONSTRAINT "tax_filing_case_reviewed_return_artifact_case_id_tax_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_artifact" ADD CONSTRAINT "tax_filing_case_reviewed_return_artifact_source_submission_id_tax_filing_case_guided_intake_handoff_id_fk" FOREIGN KEY ("source_submission_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_grant" ADD CONSTRAINT "tax_filing_case_reviewed_return_grant_case_id_tax_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_grant" ADD CONSTRAINT "tax_filing_case_reviewed_return_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_grant" ADD CONSTRAINT "tax_filing_case_reviewed_return_grant_granted_by_user_id_user_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_grant" ADD CONSTRAINT "tax_filing_case_reviewed_return_grant_revoked_by_user_id_user_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_version" ADD CONSTRAINT "tax_filing_case_reviewed_return_version_case_id_tax_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_version" ADD CONSTRAINT "tax_filing_case_reviewed_return_version_source_submission_id_tax_filing_case_guided_intake_handoff_id_fk" FOREIGN KEY ("source_submission_id") REFERENCES "public"."tax_filing_case_guided_intake_handoff"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_version" ADD CONSTRAINT "tax_filing_case_reviewed_return_version_recorded_by_user_id_user_id_fk" FOREIGN KEY ("recorded_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_event" ADD CONSTRAINT "tax_filing_case_reviewed_return_event_case_id_tax_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_event" ADD CONSTRAINT "tax_filing_case_reviewed_return_event_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "reviewed_return_version_case_id_uq" ON "tax_filing_case_reviewed_return_version" USING btree ("case_id","id");
--> statement-breakpoint
ALTER TABLE "tax_filing_case_reviewed_return_event" ADD CONSTRAINT "reviewed_return_event_version_fk" FOREIGN KEY ("case_id","return_version_id") REFERENCES "public"."tax_filing_case_reviewed_return_version"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "reviewed_return_artifact_identity_uq" ON "tax_filing_case_reviewed_return_artifact" USING btree ("case_id","artifact_id","artifact_version_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "reviewed_return_artifact_package_kind_uq" ON "tax_filing_case_reviewed_return_artifact" USING btree ("case_id","source_submission_id","prepared_package_id","kind");
--> statement-breakpoint
CREATE UNIQUE INDEX "reviewed_return_grant_active_uq" ON "tax_filing_case_reviewed_return_grant" USING btree ("case_id","user_id","scope") WHERE "tax_filing_case_reviewed_return_grant"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "reviewed_return_version_revision_uq" ON "tax_filing_case_reviewed_return_version" USING btree ("case_id","return_revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "reviewed_return_event_revision_uq" ON "tax_filing_case_reviewed_return_event" USING btree ("case_id","review_revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "reviewed_return_event_request_uq" ON "tax_filing_case_reviewed_return_event" USING btree ("actor_user_id","request_id");
--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_reviewed_return_artifact, public.tax_filing_case_reviewed_return_grant,
  public.tax_filing_case_reviewed_return_version, public.tax_filing_case_reviewed_return_event FROM PUBLIC;

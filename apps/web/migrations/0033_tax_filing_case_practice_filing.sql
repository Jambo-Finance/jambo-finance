CREATE TABLE "tax_filing_case_filing_practice_artifact" (
	"artifact_version_id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"jurisdiction" text NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"sha256" text NOT NULL,
	"authorization_reference" uuid NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"registered_by_user_id" text NOT NULL,
	CONSTRAINT "filing_practice_artifact_binding_ck" CHECK (
    ("tax_filing_case_filing_practice_artifact"."jurisdiction" = 'federal' OR "tax_filing_case_filing_practice_artifact"."jurisdiction" COLLATE "C" ~ '^[A-Z]{2}$')
    AND "tax_filing_case_filing_practice_artifact"."review_revision" > 0 AND "tax_filing_case_filing_practice_artifact"."sha256" COLLATE "C" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "filing_practice_artifact_time_ck" CHECK (
    isfinite("tax_filing_case_filing_practice_artifact"."checked_at") AND isfinite("tax_filing_case_filing_practice_artifact"."expires_at") AND "tax_filing_case_filing_practice_artifact"."expires_at" > "tax_filing_case_filing_practice_artifact"."checked_at"
    AND ("tax_filing_case_filing_practice_artifact"."revoked_at" IS NULL OR (isfinite("tax_filing_case_filing_practice_artifact"."revoked_at") AND "tax_filing_case_filing_practice_artifact"."revoked_at" >= "tax_filing_case_filing_practice_artifact"."checked_at")))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_filing_practice_event" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"jurisdiction" text NOT NULL,
	"revision" integer NOT NULL,
	"attempt_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"previous_attempt_id" uuid,
	"artifact_version_id" uuid NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"artifact_sha256" text NOT NULL,
	"authorization_reference" uuid NOT NULL,
	"action" text NOT NULL,
	"status" text NOT NULL,
	"reported_status" text,
	"evidence_reference" uuid,
	"reason" text,
	"practice_due_at" timestamp with time zone,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	CONSTRAINT "filing_practice_event_sequence_ck" CHECK (
    "tax_filing_case_filing_practice_event"."revision" > 0 AND "tax_filing_case_filing_practice_event"."attempt_number" > 0
    AND (("tax_filing_case_filing_practice_event"."attempt_number" = 1 AND "tax_filing_case_filing_practice_event"."previous_attempt_id" IS NULL)
      OR ("tax_filing_case_filing_practice_event"."attempt_number" > 1 AND "tax_filing_case_filing_practice_event"."previous_attempt_id" IS NOT NULL AND "tax_filing_case_filing_practice_event"."previous_attempt_id" <> "tax_filing_case_filing_practice_event"."attempt_id"))),
	CONSTRAINT "filing_practice_event_actor_ck" CHECK (
    octet_length("tax_filing_case_filing_practice_event"."actor_session_id") BETWEEN 1 AND 256 AND "tax_filing_case_filing_practice_event"."actor_session_id" ~ '[^[:space:]]'
    AND "tax_filing_case_filing_practice_event"."payload_hash" COLLATE "C" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "filing_practice_event_action_ck" CHECK (
    ("tax_filing_case_filing_practice_event"."id" = "tax_filing_case_filing_practice_event"."attempt_id" AND "tax_filing_case_filing_practice_event"."evidence_reference" IS NULL AND "tax_filing_case_filing_practice_event"."reported_status" IS NULL
      AND (("tax_filing_case_filing_practice_event"."action" = 'release' AND "tax_filing_case_filing_practice_event"."status" = 'SUBMITTED')
        OR ("tax_filing_case_filing_practice_event"."action" = 'validation-failed' AND "tax_filing_case_filing_practice_event"."status" = 'VALIDATION_FAILED')))
    OR ("tax_filing_case_filing_practice_event"."id" <> "tax_filing_case_filing_practice_event"."attempt_id" AND "tax_filing_case_filing_practice_event"."evidence_reference" IS NOT NULL
      AND (("tax_filing_case_filing_practice_event"."action" = 'observe' AND "tax_filing_case_filing_practice_event"."reported_status" IS NULL
          AND "tax_filing_case_filing_practice_event"."status" IN ('ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL'))
        OR ("tax_filing_case_filing_practice_event"."action" = 'evidence-conflict' AND "tax_filing_case_filing_practice_event"."reported_status" IS NOT NULL
          AND "tax_filing_case_filing_practice_event"."reported_status" IN ('ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL')
          AND "tax_filing_case_filing_practice_event"."status" IN ('SUBMITTED', 'ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL')
          AND "tax_filing_case_filing_practice_event"."reported_status" <> "tax_filing_case_filing_practice_event"."status")))),
	CONSTRAINT "filing_practice_event_time_ck" CHECK (
    isfinite("tax_filing_case_filing_practice_event"."occurred_at") AND isfinite("tax_filing_case_filing_practice_event"."recorded_at") AND "tax_filing_case_filing_practice_event"."occurred_at" <= "tax_filing_case_filing_practice_event"."recorded_at"
    AND ("tax_filing_case_filing_practice_event"."practice_due_at" IS NULL OR (isfinite("tax_filing_case_filing_practice_event"."practice_due_at") AND "tax_filing_case_filing_practice_event"."practice_due_at" >= "tax_filing_case_filing_practice_event"."occurred_at"))),
	CONSTRAINT "filing_practice_event_reason_ck" CHECK (
    "tax_filing_case_filing_practice_event"."reason" IS NULL OR (octet_length("tax_filing_case_filing_practice_event"."reason") BETWEEN 1 AND 1024 AND "tax_filing_case_filing_practice_event"."reason" ~ '[^[:space:]]')),
	CONSTRAINT "filing_practice_event_follow_up_ck" CHECK (
    ("tax_filing_case_filing_practice_event"."action" <> 'validation-failed' OR ("tax_filing_case_filing_practice_event"."reason" IS NOT NULL AND "tax_filing_case_filing_practice_event"."practice_due_at" IS NOT NULL))
    AND ("tax_filing_case_filing_practice_event"."action" <> 'observe' OR "tax_filing_case_filing_practice_event"."status" = 'ACCEPTED'
      OR ("tax_filing_case_filing_practice_event"."reason" IS NOT NULL AND "tax_filing_case_filing_practice_event"."practice_due_at" IS NOT NULL))
    AND ("tax_filing_case_filing_practice_event"."action" <> 'evidence-conflict' OR ("tax_filing_case_filing_practice_event"."reason" IS NOT NULL
      AND ("tax_filing_case_filing_practice_event"."reported_status" = 'ACCEPTED' OR "tax_filing_case_filing_practice_event"."practice_due_at" IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_filing_practice_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"scope" text NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "filing_practice_grant_scope_ck" CHECK ("tax_filing_case_filing_practice_grant"."scope" IN ('release', 'reconcile') AND "tax_filing_case_filing_practice_grant"."membership_revision" > 0),
	CONSTRAINT "filing_practice_grant_time_ck" CHECK (
    isfinite("tax_filing_case_filing_practice_grant"."granted_at") AND isfinite("tax_filing_case_filing_practice_grant"."expires_at") AND "tax_filing_case_filing_practice_grant"."expires_at" > "tax_filing_case_filing_practice_grant"."granted_at"
    AND ("tax_filing_case_filing_practice_grant"."revoked_at" IS NULL OR (isfinite("tax_filing_case_filing_practice_grant"."revoked_at") AND "tax_filing_case_filing_practice_grant"."revoked_at" >= "tax_filing_case_filing_practice_grant"."granted_at")))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "filing_practice_artifact_scope_uq" ON "tax_filing_case_filing_practice_artifact" USING btree ("case_id","jurisdiction","artifact_version_id","return_version_id","review_revision","sha256","authorization_reference");
--> statement-breakpoint
CREATE UNIQUE INDEX "filing_practice_event_scope_uq" ON "tax_filing_case_filing_practice_event" USING btree ("case_id","jurisdiction","id");
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_artifact" ADD CONSTRAINT "filing_practice_artifact_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_artifact" ADD CONSTRAINT "filing_practice_artifact_registrar_fk" FOREIGN KEY ("registered_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_artifact" ADD CONSTRAINT "filing_practice_artifact_return_fk" FOREIGN KEY ("case_id","return_version_id") REFERENCES "public"."tax_filing_case_reviewed_return_version"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_event" ADD CONSTRAINT "filing_practice_event_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_event" ADD CONSTRAINT "tax_filing_case_filing_practice_event_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_event" ADD CONSTRAINT "filing_practice_event_artifact_fk" FOREIGN KEY ("case_id","jurisdiction","artifact_version_id","return_version_id","review_revision","artifact_sha256","authorization_reference") REFERENCES "public"."tax_filing_case_filing_practice_artifact"("case_id","jurisdiction","artifact_version_id","return_version_id","review_revision","sha256","authorization_reference") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_event" ADD CONSTRAINT "filing_practice_event_attempt_fk" FOREIGN KEY ("case_id","jurisdiction","attempt_id") REFERENCES "public"."tax_filing_case_filing_practice_event"("case_id","jurisdiction","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_event" ADD CONSTRAINT "filing_practice_event_previous_attempt_fk" FOREIGN KEY ("case_id","jurisdiction","previous_attempt_id") REFERENCES "public"."tax_filing_case_filing_practice_event"("case_id","jurisdiction","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_grant" ADD CONSTRAINT "filing_practice_grant_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_grant" ADD CONSTRAINT "tax_filing_case_filing_practice_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_filing_practice_grant" ADD CONSTRAINT "filing_practice_grant_issuer_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "filing_practice_event_revision_uq" ON "tax_filing_case_filing_practice_event" USING btree ("case_id","revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "filing_practice_event_request_uq" ON "tax_filing_case_filing_practice_event" USING btree ("actor_user_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "filing_practice_event_evidence_uq" ON "tax_filing_case_filing_practice_event" USING btree ("case_id","evidence_reference") WHERE "tax_filing_case_filing_practice_event"."evidence_reference" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "filing_practice_attempt_number_uq" ON "tax_filing_case_filing_practice_event" USING btree ("case_id","jurisdiction","attempt_number") WHERE "tax_filing_case_filing_practice_event"."id" = "tax_filing_case_filing_practice_event"."attempt_id";
--> statement-breakpoint
CREATE INDEX "filing_practice_event_jurisdiction_ix" ON "tax_filing_case_filing_practice_event" USING btree ("case_id","jurisdiction","revision");
--> statement-breakpoint
CREATE INDEX "filing_practice_event_attempt_ix" ON "tax_filing_case_filing_practice_event" USING btree ("case_id","attempt_id","revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "filing_practice_grant_active_uq" ON "tax_filing_case_filing_practice_grant" USING btree ("case_id","user_id","scope") WHERE "tax_filing_case_filing_practice_grant"."revoked_at" IS NULL;
--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_filing_practice_artifact, public.tax_filing_case_filing_practice_event,
  public.tax_filing_case_filing_practice_grant FROM PUBLIC;

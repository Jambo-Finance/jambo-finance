CREATE TABLE "tax_filing_case_manual_filing_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"office_id" uuid NOT NULL,
	"lane" text NOT NULL,
	"jurisdiction" text NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"scope" text NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "manual_filing_grant_scope_ck" CHECK ("tax_filing_case_manual_filing_grant"."lane" IN ('rehearsal','office')
    AND ("tax_filing_case_manual_filing_grant"."jurisdiction" = 'federal' OR "tax_filing_case_manual_filing_grant"."jurisdiction" COLLATE "C" ~ '^[A-Z]{2}$')
    AND "tax_filing_case_manual_filing_grant"."scope" IN ('check','release','reconcile') AND "tax_filing_case_manual_filing_grant"."membership_revision" > 0),
	CONSTRAINT "manual_filing_grant_time_ck" CHECK (isfinite("tax_filing_case_manual_filing_grant"."granted_at") AND isfinite("tax_filing_case_manual_filing_grant"."expires_at")
    AND "tax_filing_case_manual_filing_grant"."expires_at" > "tax_filing_case_manual_filing_grant"."granted_at"
    AND ("tax_filing_case_manual_filing_grant"."revoked_at" IS NULL OR (isfinite("tax_filing_case_manual_filing_grant"."revoked_at") AND "tax_filing_case_manual_filing_grant"."revoked_at" >= "tax_filing_case_manual_filing_grant"."granted_at")))
);

--> statement-breakpoint
CREATE TABLE "tax_filing_case_manual_filing_evidence" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"office_id" uuid NOT NULL,
	"lane" text NOT NULL,
	"jurisdiction" text NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"kind" text NOT NULL,
	"package_evidence_id" uuid,
	"outcome" text,
	"artifact_version_id" uuid,
	"artifact_sha256" text,
	"authorization_reference" uuid,
	"transmission_binding_id" uuid,
	"source_sha256" text NOT NULL,
	"custody_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"verified_by_user_id" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"provider_return_id" text,
	"provider_transmission_id" text,
	"reason_code" text,
	"follow_up_user_id" text,
	"due_at" timestamp with time zone,
	CONSTRAINT "manual_filing_evidence_scope_ck" CHECK ("tax_filing_case_manual_filing_evidence"."lane" IN ('rehearsal','office')
    AND ("tax_filing_case_manual_filing_evidence"."jurisdiction" = 'federal' OR "tax_filing_case_manual_filing_evidence"."jurisdiction" COLLATE "C" ~ '^[A-Z]{2}$') AND "tax_filing_case_manual_filing_evidence"."review_revision" > 0),
	CONSTRAINT "manual_filing_evidence_shape_ck" CHECK (
    ("tax_filing_case_manual_filing_evidence"."kind" = 'release-package' AND "tax_filing_case_manual_filing_evidence"."package_evidence_id" IS NULL AND "tax_filing_case_manual_filing_evidence"."outcome" IS NULL
      AND "tax_filing_case_manual_filing_evidence"."artifact_version_id" IS NOT NULL AND "tax_filing_case_manual_filing_evidence"."artifact_sha256" IS NOT NULL
      AND "tax_filing_case_manual_filing_evidence"."authorization_reference" IS NOT NULL AND "tax_filing_case_manual_filing_evidence"."transmission_binding_id" IS NULL)
    OR ("tax_filing_case_manual_filing_evidence"."package_evidence_id" IS NOT NULL AND "tax_filing_case_manual_filing_evidence"."package_evidence_id" <> "tax_filing_case_manual_filing_evidence"."id"
      AND "tax_filing_case_manual_filing_evidence"."artifact_version_id" IS NULL AND "tax_filing_case_manual_filing_evidence"."artifact_sha256" IS NULL AND "tax_filing_case_manual_filing_evidence"."authorization_reference" IS NULL
      AND "tax_filing_case_manual_filing_evidence"."transmission_binding_id" IS NOT NULL AND "tax_filing_case_manual_filing_evidence"."outcome" IS NOT NULL
      AND (("tax_filing_case_manual_filing_evidence"."kind" = 'transmission' AND "tax_filing_case_manual_filing_evidence"."outcome" IN ('NOT_TRANSMITTED','TRANSMISSION_UNCONFIRMED','SUBMITTED'))
        OR ("tax_filing_case_manual_filing_evidence"."kind" = 'acknowledgment' AND "tax_filing_case_manual_filing_evidence"."outcome" IN ('ACCEPTED','REJECTED_RETRYABLE','REJECTED_FINAL'))))),
	CONSTRAINT "manual_filing_evidence_hash_ck" CHECK ("tax_filing_case_manual_filing_evidence"."source_sha256" COLLATE "C" ~ '^[0-9a-f]{64}$'
    AND ("tax_filing_case_manual_filing_evidence"."artifact_sha256" IS NULL OR "tax_filing_case_manual_filing_evidence"."artifact_sha256" COLLATE "C" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "manual_filing_evidence_time_ck" CHECK (isfinite("tax_filing_case_manual_filing_evidence"."occurred_at") AND isfinite("tax_filing_case_manual_filing_evidence"."verified_at")
    AND "tax_filing_case_manual_filing_evidence"."occurred_at" <= "tax_filing_case_manual_filing_evidence"."verified_at"
    AND ("tax_filing_case_manual_filing_evidence"."revoked_at" IS NULL OR (isfinite("tax_filing_case_manual_filing_evidence"."revoked_at") AND "tax_filing_case_manual_filing_evidence"."revoked_at" >= "tax_filing_case_manual_filing_evidence"."verified_at"))
    AND ("tax_filing_case_manual_filing_evidence"."due_at" IS NULL OR (isfinite("tax_filing_case_manual_filing_evidence"."due_at") AND "tax_filing_case_manual_filing_evidence"."due_at" >= "tax_filing_case_manual_filing_evidence"."occurred_at"))),
	CONSTRAINT "manual_filing_evidence_provider_ck" CHECK (
    ("tax_filing_case_manual_filing_evidence"."provider_return_id" IS NULL OR (octet_length("tax_filing_case_manual_filing_evidence"."provider_return_id") BETWEEN 1 AND 256
      AND "tax_filing_case_manual_filing_evidence"."provider_return_id" ~ '[^[:space:]]' AND "tax_filing_case_manual_filing_evidence"."provider_return_id" !~ '[[:cntrl:]]'))
    AND ("tax_filing_case_manual_filing_evidence"."provider_transmission_id" IS NULL OR (octet_length("tax_filing_case_manual_filing_evidence"."provider_transmission_id") BETWEEN 1 AND 256
      AND "tax_filing_case_manual_filing_evidence"."provider_transmission_id" ~ '[^[:space:]]' AND "tax_filing_case_manual_filing_evidence"."provider_transmission_id" !~ '[[:cntrl:]]'))),
	CONSTRAINT "manual_filing_evidence_follow_up_ck" CHECK (
    ("tax_filing_case_manual_filing_evidence"."reason_code" IS NULL OR (octet_length("tax_filing_case_manual_filing_evidence"."reason_code") BETWEEN 1 AND 80
      AND "tax_filing_case_manual_filing_evidence"."reason_code" COLLATE "C" ~ '^[A-Za-z0-9_.:-]+$'))
    AND ("tax_filing_case_manual_filing_evidence"."outcome" NOT IN ('NOT_TRANSMITTED','REJECTED_RETRYABLE','REJECTED_FINAL')
      OR ("tax_filing_case_manual_filing_evidence"."reason_code" IS NOT NULL AND "tax_filing_case_manual_filing_evidence"."follow_up_user_id" IS NOT NULL AND "tax_filing_case_manual_filing_evidence"."due_at" IS NOT NULL)))
);

--> statement-breakpoint
CREATE TABLE "tax_filing_case_manual_filing_event" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"office_id" uuid NOT NULL,
	"lane" text NOT NULL,
	"jurisdiction" text NOT NULL,
	"revision" integer NOT NULL,
	"package_evidence_id" uuid NOT NULL,
	"evidence_id" uuid NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"grant_id" uuid NOT NULL,
	"action" text NOT NULL,
	"outcome" text,
	"attempt_id" uuid,
	"attempt_number" integer,
	"previous_attempt_id" uuid,
	"transmission_binding_id" uuid,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "manual_filing_event_scope_ck" CHECK ("tax_filing_case_manual_filing_event"."lane" IN ('rehearsal','office')
    AND ("tax_filing_case_manual_filing_event"."jurisdiction" = 'federal' OR "tax_filing_case_manual_filing_event"."jurisdiction" COLLATE "C" ~ '^[A-Z]{2}$')
    AND "tax_filing_case_manual_filing_event"."revision" > 0 AND "tax_filing_case_manual_filing_event"."review_revision" > 0 AND isfinite("tax_filing_case_manual_filing_event"."recorded_at")),
	CONSTRAINT "manual_filing_event_actor_ck" CHECK (octet_length("tax_filing_case_manual_filing_event"."actor_session_id") BETWEEN 1 AND 256
    AND "tax_filing_case_manual_filing_event"."actor_session_id" ~ '[^[:space:]]' AND "tax_filing_case_manual_filing_event"."actor_session_id" !~ '[[:cntrl:]]'
    AND "tax_filing_case_manual_filing_event"."payload_hash" COLLATE "C" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "manual_filing_event_shape_ck" CHECK (
    ("tax_filing_case_manual_filing_event"."action" = 'confirm-check' AND "tax_filing_case_manual_filing_event"."evidence_id" = "tax_filing_case_manual_filing_event"."package_evidence_id" AND "tax_filing_case_manual_filing_event"."outcome" IS NULL
      AND "tax_filing_case_manual_filing_event"."attempt_id" IS NULL AND "tax_filing_case_manual_filing_event"."attempt_number" IS NULL
      AND "tax_filing_case_manual_filing_event"."previous_attempt_id" IS NULL AND "tax_filing_case_manual_filing_event"."transmission_binding_id" IS NULL)
    OR ("tax_filing_case_manual_filing_event"."action" IN ('record-transmission','record-acknowledgment') AND "tax_filing_case_manual_filing_event"."evidence_id" <> "tax_filing_case_manual_filing_event"."package_evidence_id"
      AND "tax_filing_case_manual_filing_event"."outcome" IS NOT NULL AND "tax_filing_case_manual_filing_event"."transmission_binding_id" IS NOT NULL
      AND "tax_filing_case_manual_filing_event"."attempt_id" IS NOT NULL AND "tax_filing_case_manual_filing_event"."attempt_number" IS NOT NULL
      AND (("tax_filing_case_manual_filing_event"."attempt_number" = 1 AND "tax_filing_case_manual_filing_event"."previous_attempt_id" IS NULL)
        OR ("tax_filing_case_manual_filing_event"."attempt_number" > 1 AND "tax_filing_case_manual_filing_event"."previous_attempt_id" IS NOT NULL AND "tax_filing_case_manual_filing_event"."previous_attempt_id" <> "tax_filing_case_manual_filing_event"."attempt_id"
          AND "tax_filing_case_manual_filing_event"."previous_attempt_id" <> "tax_filing_case_manual_filing_event"."id"))
      AND (("tax_filing_case_manual_filing_event"."action" = 'record-transmission' AND "tax_filing_case_manual_filing_event"."outcome" IN ('NOT_TRANSMITTED','TRANSMISSION_UNCONFIRMED','SUBMITTED'))
        OR ("tax_filing_case_manual_filing_event"."action" = 'record-acknowledgment' AND "tax_filing_case_manual_filing_event"."id" <> "tax_filing_case_manual_filing_event"."attempt_id"
          AND "tax_filing_case_manual_filing_event"."outcome" IN ('ACCEPTED','REJECTED_RETRYABLE','REJECTED_FINAL')))))
);

--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_grant_binding_uq" ON "tax_filing_case_manual_filing_grant" USING btree ("case_id","office_id","lane","jurisdiction","user_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_grant_active_uq" ON "tax_filing_case_manual_filing_grant" USING btree ("case_id","office_id","lane","jurisdiction","user_id","scope") WHERE "tax_filing_case_manual_filing_grant"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_evidence_binding_uq" ON "tax_filing_case_manual_filing_evidence" USING btree ("case_id","office_id","lane","jurisdiction","return_version_id","review_revision","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_evidence_result_uq" ON "tax_filing_case_manual_filing_evidence" USING btree ("case_id","office_id","lane","jurisdiction","return_version_id","review_revision","id","package_evidence_id","transmission_binding_id","outcome");
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_event_identity_uq" ON "tax_filing_case_manual_filing_event" USING btree ("case_id","office_id","lane","jurisdiction","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_event_attempt_binding_uq" ON "tax_filing_case_manual_filing_event" USING btree ("case_id","office_id","lane","jurisdiction","id","attempt_number","package_evidence_id","transmission_binding_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_event_revision_uq" ON "tax_filing_case_manual_filing_event" USING btree ("case_id","office_id","lane","revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_event_request_uq" ON "tax_filing_case_manual_filing_event" USING btree ("actor_user_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_event_evidence_uq" ON "tax_filing_case_manual_filing_event" USING btree ("evidence_id") WHERE "tax_filing_case_manual_filing_event"."action" <> 'confirm-check';
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_event_check_uq" ON "tax_filing_case_manual_filing_event" USING btree ("package_evidence_id","actor_user_id") WHERE "tax_filing_case_manual_filing_event"."action" = 'confirm-check';
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_event_attempt_uq" ON "tax_filing_case_manual_filing_event" USING btree ("case_id","office_id","lane","jurisdiction","attempt_number") WHERE "tax_filing_case_manual_filing_event"."id" = "tax_filing_case_manual_filing_event"."attempt_id";
--> statement-breakpoint
CREATE UNIQUE INDEX "manual_filing_event_transmission_uq" ON "tax_filing_case_manual_filing_event" USING btree ("office_id","lane","jurisdiction","transmission_binding_id") WHERE "tax_filing_case_manual_filing_event"."id" = "tax_filing_case_manual_filing_event"."attempt_id";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_grant" ADD CONSTRAINT "manual_filing_grant_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_grant" ADD CONSTRAINT "manual_filing_grant_user_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_grant" ADD CONSTRAINT "manual_filing_grant_issuer_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_evidence" ADD CONSTRAINT "manual_filing_evidence_return_fk" FOREIGN KEY ("case_id","return_version_id") REFERENCES "public"."tax_filing_case_reviewed_return_version"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_evidence" ADD CONSTRAINT "manual_filing_evidence_review_fk" FOREIGN KEY ("case_id","review_revision") REFERENCES "public"."tax_filing_case_reviewed_return_event"("case_id","review_revision") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_evidence" ADD CONSTRAINT "manual_filing_evidence_package_fk" FOREIGN KEY ("case_id","office_id","lane","jurisdiction","return_version_id","review_revision","package_evidence_id") REFERENCES "public"."tax_filing_case_manual_filing_evidence"("case_id","office_id","lane","jurisdiction","return_version_id","review_revision","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_evidence" ADD CONSTRAINT "manual_filing_evidence_registrar_fk" FOREIGN KEY ("verified_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_evidence" ADD CONSTRAINT "manual_filing_evidence_follow_up_fk" FOREIGN KEY ("follow_up_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_event" ADD CONSTRAINT "manual_filing_event_grant_fk" FOREIGN KEY ("case_id","office_id","lane","jurisdiction","actor_user_id","grant_id") REFERENCES "public"."tax_filing_case_manual_filing_grant"("case_id","office_id","lane","jurisdiction","user_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_event" ADD CONSTRAINT "manual_filing_event_package_fk" FOREIGN KEY ("case_id","office_id","lane","jurisdiction","return_version_id","review_revision","package_evidence_id") REFERENCES "public"."tax_filing_case_manual_filing_evidence"("case_id","office_id","lane","jurisdiction","return_version_id","review_revision","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_event" ADD CONSTRAINT "manual_filing_event_evidence_fk" FOREIGN KEY ("case_id","office_id","lane","jurisdiction","return_version_id","review_revision","evidence_id","package_evidence_id","transmission_binding_id","outcome") REFERENCES "public"."tax_filing_case_manual_filing_evidence"("case_id","office_id","lane","jurisdiction","return_version_id","review_revision","id","package_evidence_id","transmission_binding_id","outcome") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_event" ADD CONSTRAINT "manual_filing_event_attempt_fk" FOREIGN KEY ("case_id","office_id","lane","jurisdiction","attempt_id","attempt_number","package_evidence_id","transmission_binding_id") REFERENCES "public"."tax_filing_case_manual_filing_event"("case_id","office_id","lane","jurisdiction","id","attempt_number","package_evidence_id","transmission_binding_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_manual_filing_event" ADD CONSTRAINT "manual_filing_event_previous_fk" FOREIGN KEY ("case_id","office_id","lane","jurisdiction","previous_attempt_id") REFERENCES "public"."tax_filing_case_manual_filing_event"("case_id","office_id","lane","jurisdiction","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "manual_filing_event_history_ix" ON "tax_filing_case_manual_filing_event" USING btree ("case_id","office_id","lane","jurisdiction","revision");
--> statement-breakpoint
CREATE INDEX "manual_filing_event_attempt_ix" ON "tax_filing_case_manual_filing_event" USING btree ("attempt_id","revision");
--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_manual_filing_grant, public.tax_filing_case_manual_filing_evidence, public.tax_filing_case_manual_filing_event FROM PUBLIC;

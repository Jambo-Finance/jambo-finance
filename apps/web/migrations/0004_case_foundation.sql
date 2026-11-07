CREATE TABLE "staff_access" (
	"user_id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'suspended' NOT NULL,
	"can_handle_support" boolean DEFAULT false NOT NULL,
	"can_manage_support" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "staff_status_ck" CHECK ("staff_access"."status" IN ('active', 'suspended')),
	CONSTRAINT "staff_revision_ck" CHECK ("staff_access"."revision" > 0),
	CONSTRAINT "staff_manager_handler_ck" CHECK (NOT "staff_access"."can_manage_support" OR "staff_access"."can_handle_support")
);
--> statement-breakpoint
CREATE TABLE "case_client_access" (
	"case_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"revoked_by_user_id" text,
	"revoked_at" timestamp with time zone,
	"revocation_reason" text,
	CONSTRAINT "case_client_pk" PRIMARY KEY("case_id","user_id"),
	CONSTRAINT "case_client_revision_ck" CHECK ("case_client_access"."revision" > 0),
	CONSTRAINT "case_client_revocation_ck" CHECK (
    ("case_client_access"."revoked_at" IS NULL AND "case_client_access"."revoked_by_user_id" IS NULL
      AND "case_client_access"."revocation_reason" IS NULL)
    OR
    ("case_client_access"."revoked_at" IS NOT NULL AND "case_client_access"."revoked_by_user_id" IS NOT NULL
      AND "case_client_access"."revocation_reason" IS NOT NULL
      AND "case_client_access"."revoked_at" >= "case_client_access"."granted_at"
      AND "case_client_access"."revocation_reason" ~ '[^[:space:]]'
      AND octet_length("case_client_access"."revocation_reason") <= 1024)
  )
);
--> statement-breakpoint
CREATE TABLE "case_support_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"staff_user_id" text NOT NULL,
	"staff_revision" integer NOT NULL,
	"kind" text NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"grant_reason" text NOT NULL,
	"revoked_by_user_id" text,
	"revoked_at" timestamp with time zone,
	"revocation_reason" text,
	CONSTRAINT "support_kind_ck" CHECK ("case_support_grant"."kind" IN ('primary', 'escalation')),
	CONSTRAINT "support_staff_revision_ck" CHECK ("case_support_grant"."staff_revision" > 0),
	CONSTRAINT "support_grant_reason_ck" CHECK (
    "case_support_grant"."grant_reason" ~ '[^[:space:]]'
    AND octet_length("case_support_grant"."grant_reason") <= 1024
  ),
	CONSTRAINT "support_revocation_ck" CHECK (
    ("case_support_grant"."revoked_at" IS NULL AND "case_support_grant"."revoked_by_user_id" IS NULL
      AND "case_support_grant"."revocation_reason" IS NULL)
    OR
    ("case_support_grant"."revoked_at" IS NOT NULL AND "case_support_grant"."revoked_by_user_id" IS NOT NULL
      AND "case_support_grant"."revocation_reason" IS NOT NULL
      AND "case_support_grant"."revoked_at" >= "case_support_grant"."granted_at"
      AND "case_support_grant"."revocation_reason" ~ '[^[:space:]]'
      AND octet_length("case_support_grant"."revocation_reason") <= 1024)
  )
);
--> statement-breakpoint
CREATE TABLE "filing_case" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tax_year" integer NOT NULL,
	"service_code" text DEFAULT 'individual_return' NOT NULL,
	"workflow_state" text DEFAULT 'DRAFT' NOT NULL,
	"created_by_user_id" text NOT NULL,
	"creation_request_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"last_message_number" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "case_tax_year_ck" CHECK ("filing_case"."tax_year" BETWEEN 1900 AND 9999),
	CONSTRAINT "case_service_ck" CHECK ("filing_case"."service_code" = 'individual_return'),
	CONSTRAINT "case_state_ck" CHECK ("filing_case"."workflow_state" IN (
    'DRAFT', 'COLLECTING_DOCUMENTS', 'READY_FOR_STAFF', 'STAFF_REVIEW',
    'CLIENT_ACTION_REQUIRED', 'READY_FOR_MANUAL_PREP', 'PREP_IN_PROGRESS',
    'QA_REVIEW', 'AWAITING_SIGNATURE', 'READY_FOR_ERO_RELEASE',
    'FILING_MONITORING', 'COMPLETED', 'CANCELLED', 'OUT_OF_SCOPE'
  )),
	CONSTRAINT "case_revision_ck" CHECK ("filing_case"."revision" > 0),
	CONSTRAINT "case_message_number_ck" CHECK ("filing_case"."last_message_number" >= 0)
);
--> statement-breakpoint
CREATE TABLE "case_message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"message_number" bigint NOT NULL,
	"author_user_id" text NOT NULL,
	"client_request_id" uuid NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "message_number_ck" CHECK ("case_message"."message_number" > 0),
	CONSTRAINT "message_body_ck" CHECK (
    "case_message"."body" ~ '[^[:space:]]'
    AND octet_length("case_message"."body") <= 32768
  )
);
--> statement-breakpoint
CREATE TABLE "audit_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" text,
	"actor_session_id" text,
	"subject_user_id" text,
	"case_id" uuid,
	"resource_id" uuid,
	"action" text NOT NULL,
	"request_id" uuid NOT NULL,
	"previous_revision" integer,
	"revision" integer,
	"staff_status" text,
	"can_handle_support" boolean,
	"can_manage_support" boolean,
	"grant_kind" text,
	"message_number" bigint,
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "audit_actor_kind_ck" CHECK ("audit_event"."actor_kind" IN ('user', 'bootstrap')),
	CONSTRAINT "audit_action_ck" CHECK ("audit_event"."action" IN (
    'staff.bootstrap', 'staff.approved', 'staff.suspended',
    'staff.reactivated', 'staff.permissions_changed', 'case.created',
    'client.granted', 'client.revoked', 'support.granted',
    'support.revoked', 'message.created'
  )),
	CONSTRAINT "audit_actor_ck" CHECK (
    ("audit_event"."actor_kind" = 'user' AND "audit_event"."actor_user_id" IS NOT NULL
      AND "audit_event"."actor_session_id" IS NOT NULL AND "audit_event"."action" <> 'staff.bootstrap')
    OR
    ("audit_event"."actor_kind" = 'bootstrap' AND "audit_event"."actor_user_id" IS NULL
      AND "audit_event"."actor_session_id" IS NULL AND "audit_event"."action" = 'staff.bootstrap'
      AND "audit_event"."subject_user_id" IS NOT NULL AND "audit_event"."case_id" IS NULL)
  ),
	CONSTRAINT "audit_previous_revision_ck" CHECK ("audit_event"."previous_revision" IS NULL OR "audit_event"."previous_revision" > 0),
	CONSTRAINT "audit_revision_ck" CHECK ("audit_event"."revision" IS NULL OR "audit_event"."revision" > 0),
	CONSTRAINT "audit_staff_status_ck" CHECK ("audit_event"."staff_status" IS NULL OR "audit_event"."staff_status" IN ('active', 'suspended')),
	CONSTRAINT "audit_grant_kind_ck" CHECK ("audit_event"."grant_kind" IS NULL OR "audit_event"."grant_kind" IN ('primary', 'escalation')),
	CONSTRAINT "audit_message_number_ck" CHECK ("audit_event"."message_number" IS NULL OR "audit_event"."message_number" > 0)
);
--> statement-breakpoint
ALTER TABLE "staff_access" ADD CONSTRAINT "staff_access_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_client_access" ADD CONSTRAINT "case_client_access_case_id_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."filing_case"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_client_access" ADD CONSTRAINT "case_client_access_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_client_access" ADD CONSTRAINT "case_client_access_granted_by_user_id_user_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_client_access" ADD CONSTRAINT "case_client_access_revoked_by_user_id_user_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_support_grant" ADD CONSTRAINT "case_support_grant_case_id_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."filing_case"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_support_grant" ADD CONSTRAINT "case_support_grant_staff_user_id_staff_access_user_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."staff_access"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_support_grant" ADD CONSTRAINT "case_support_grant_granted_by_user_id_user_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_support_grant" ADD CONSTRAINT "case_support_grant_revoked_by_user_id_user_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "filing_case" ADD CONSTRAINT "filing_case_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_message" ADD CONSTRAINT "case_message_case_id_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."filing_case"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_message" ADD CONSTRAINT "case_message_author_user_id_user_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_subject_user_id_user_id_fk" FOREIGN KEY ("subject_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_case_id_filing_case_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."filing_case"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "case_client_inbox_ix" ON "case_client_access" USING btree ("user_id","case_id") WHERE "case_client_access"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "support_unrevoked_user_uq" ON "case_support_grant" USING btree ("case_id","staff_user_id") WHERE "case_support_grant"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "support_unrevoked_primary_uq" ON "case_support_grant" USING btree ("case_id") WHERE "case_support_grant"."revoked_at" IS NULL AND "case_support_grant"."kind" = 'primary';--> statement-breakpoint
CREATE INDEX "support_staff_inbox_ix" ON "case_support_grant" USING btree ("staff_user_id","case_id") WHERE "case_support_grant"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "case_creation_request_uq" ON "filing_case" USING btree ("created_by_user_id","creation_request_id");--> statement-breakpoint
CREATE INDEX "case_creator_year_ix" ON "filing_case" USING btree ("created_by_user_id","tax_year");--> statement-breakpoint
CREATE INDEX "case_queue_ix" ON "filing_case" USING btree ("workflow_state","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "message_case_number_uq" ON "case_message" USING btree ("case_id","message_number");--> statement-breakpoint
CREATE UNIQUE INDEX "message_request_uq" ON "case_message" USING btree ("case_id","author_user_id","client_request_id");--> statement-breakpoint
CREATE INDEX "message_author_ix" ON "case_message" USING btree ("author_user_id");--> statement-breakpoint
CREATE INDEX "audit_case_time_ix" ON "audit_event" USING btree ("case_id","occurred_at","id");--> statement-breakpoint
CREATE INDEX "audit_subject_time_ix" ON "audit_event" USING btree ("subject_user_id","occurred_at","id");
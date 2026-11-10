CREATE TABLE "tax_filing_case_intake" (
	"tax_filing_case_id" uuid PRIMARY KEY NOT NULL,
	"filing_status" text,
	"residence_state" text,
	"dependent_count" integer,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "tax_filing_case_intake_status_ck" CHECK (
    "tax_filing_case_intake"."filing_status" IS NULL OR "tax_filing_case_intake"."filing_status" IN (
      'single', 'marriedFilingJointly', 'marriedFilingSeparately',
      'headOfHousehold', 'qualifyingSurvivingSpouse'
    )
  ),
	CONSTRAINT "tax_filing_case_intake_state_ck" CHECK (
    "tax_filing_case_intake"."residence_state" IS NULL OR "tax_filing_case_intake"."residence_state" IN (
      'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
      'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
      'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
      'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
      'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC'
    )
  ),
	CONSTRAINT "tax_filing_case_intake_dependents_ck" CHECK (
    "tax_filing_case_intake"."dependent_count" IS NULL OR "tax_filing_case_intake"."dependent_count" BETWEEN 0 AND 99
  ),
	CONSTRAINT "tax_filing_case_intake_revision_ck" CHECK ("tax_filing_case_intake"."revision" > 0),
	CONSTRAINT "tax_filing_case_intake_time_ck" CHECK (
    isfinite("tax_filing_case_intake"."created_at") AND isfinite("tax_filing_case_intake"."updated_at")
      AND "tax_filing_case_intake"."updated_at" >= "tax_filing_case_intake"."created_at"
  )
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_intake_command" (
	"actor_user_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"payload_hash" text NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"result_revision" integer NOT NULL,
	"result_filing_status" text,
	"result_residence_state" text,
	"result_dependent_count" integer,
	"result_updated_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "tax_filing_case_intake_command_pk" PRIMARY KEY("actor_user_id","request_id"),
	CONSTRAINT "tax_filing_case_intake_command_operation_ck" CHECK (
    "tax_filing_case_intake_command"."operation" IN ('create-or-resume', 'save')
  ),
	CONSTRAINT "tax_filing_case_intake_command_hash_ck" CHECK ("tax_filing_case_intake_command"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "tax_filing_case_intake_command_revision_ck" CHECK (
    "tax_filing_case_intake_command"."result_revision" >= 0 AND ("tax_filing_case_intake_command"."operation" <> 'save' OR "tax_filing_case_intake_command"."result_revision" > 0)
      AND ("tax_filing_case_intake_command"."result_revision" <> 0 OR ("tax_filing_case_intake_command"."result_filing_status" IS NULL
        AND "tax_filing_case_intake_command"."result_residence_state" IS NULL AND "tax_filing_case_intake_command"."result_dependent_count" IS NULL))
  ),
	CONSTRAINT "tax_filing_case_intake_command_status_ck" CHECK (
    "tax_filing_case_intake_command"."result_filing_status" IS NULL OR "tax_filing_case_intake_command"."result_filing_status" IN (
      'single', 'marriedFilingJointly', 'marriedFilingSeparately',
      'headOfHousehold', 'qualifyingSurvivingSpouse'
    )
  ),
	CONSTRAINT "tax_filing_case_intake_command_state_ck" CHECK (
    "tax_filing_case_intake_command"."result_residence_state" IS NULL OR "tax_filing_case_intake_command"."result_residence_state" IN (
      'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
      'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
      'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
      'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
      'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC'
    )
  ),
	CONSTRAINT "tax_filing_case_intake_command_dependents_ck" CHECK (
    "tax_filing_case_intake_command"."result_dependent_count" IS NULL OR "tax_filing_case_intake_command"."result_dependent_count" BETWEEN 0 AND 99
  ),
	CONSTRAINT "tax_filing_case_intake_command_time_ck" CHECK (
    isfinite("tax_filing_case_intake_command"."result_updated_at") AND isfinite("tax_filing_case_intake_command"."created_at")
  )
);
--> statement-breakpoint
ALTER TABLE "audit_event" DROP CONSTRAINT "audit_action_ck";--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake" ADD CONSTRAINT "tax_filing_case_intake_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_command" ADD CONSTRAINT "tax_filing_case_intake_command_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_command" ADD CONSTRAINT "tax_filing_case_intake_command_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tax_filing_case_intake_command_case_ix" ON "tax_filing_case_intake_command" USING btree ("tax_filing_case_id","created_at","request_id");--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_action_ck" CHECK ("audit_event"."action" IN (
    'staff.bootstrap', 'staff.approved', 'staff.suspended',
    'staff.reactivated', 'staff.permissions_changed', 'tax_filing_case.created',
    'client.granted', 'client.revoked', 'support.granted',
    'support.revoked', 'message.created', 'intake.created', 'intake.saved'
  ));

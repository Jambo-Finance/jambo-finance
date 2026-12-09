CREATE TABLE "tax_filing_case_intake_spouse_invitation" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"spouse_person_id" uuid NOT NULL,
	"person_binding_hash" text NOT NULL,
	"issued_intake_revision" integer NOT NULL,
	"issued_client_access_revision" integer NOT NULL,
	"intended_email" text NOT NULL,
	"intended_user_id" text,
	"token_hash" text NOT NULL,
	"issued_by_user_id" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_by_user_id" text,
	"accepted_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "intake_spouse_invite_case_id_uq" UNIQUE("tax_filing_case_id","id"),
	CONSTRAINT "intake_spouse_invite_revision_ck" CHECK ("tax_filing_case_intake_spouse_invitation"."issued_intake_revision" > 0 AND "tax_filing_case_intake_spouse_invitation"."issued_client_access_revision" > 0),
	CONSTRAINT "intake_spouse_invite_hash_ck" CHECK ("tax_filing_case_intake_spouse_invitation"."person_binding_hash" ~ '^[0-9a-f]{64}$' AND "tax_filing_case_intake_spouse_invitation"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_spouse_invite_email_ck" CHECK ("tax_filing_case_intake_spouse_invitation"."intended_email" = lower(btrim("tax_filing_case_intake_spouse_invitation"."intended_email"))
    AND octet_length("tax_filing_case_intake_spouse_invitation"."intended_email") BETWEEN 3 AND 254),
	CONSTRAINT "intake_spouse_invite_actor_ck" CHECK ("tax_filing_case_intake_spouse_invitation"."intended_user_id" IS DISTINCT FROM "tax_filing_case_intake_spouse_invitation"."issued_by_user_id"
    AND "tax_filing_case_intake_spouse_invitation"."accepted_by_user_id" IS DISTINCT FROM "tax_filing_case_intake_spouse_invitation"."issued_by_user_id"
    AND ("tax_filing_case_intake_spouse_invitation"."intended_user_id" IS NULL OR "tax_filing_case_intake_spouse_invitation"."accepted_by_user_id" IS NULL OR "tax_filing_case_intake_spouse_invitation"."accepted_by_user_id" = "tax_filing_case_intake_spouse_invitation"."intended_user_id")),
	CONSTRAINT "intake_spouse_invite_accept_ck" CHECK (("tax_filing_case_intake_spouse_invitation"."accepted_by_user_id" IS NULL) = ("tax_filing_case_intake_spouse_invitation"."accepted_at" IS NULL)),
	CONSTRAINT "intake_spouse_invite_revoke_ck" CHECK (("tax_filing_case_intake_spouse_invitation"."revoked_by_user_id" IS NULL) = ("tax_filing_case_intake_spouse_invitation"."revoked_at" IS NULL)),
	CONSTRAINT "intake_spouse_invite_time_ck" CHECK (isfinite("tax_filing_case_intake_spouse_invitation"."issued_at") AND isfinite("tax_filing_case_intake_spouse_invitation"."expires_at")
    AND "tax_filing_case_intake_spouse_invitation"."expires_at" > "tax_filing_case_intake_spouse_invitation"."issued_at"
    AND ("tax_filing_case_intake_spouse_invitation"."accepted_at" IS NULL OR ("tax_filing_case_intake_spouse_invitation"."accepted_at" >= "tax_filing_case_intake_spouse_invitation"."issued_at" AND "tax_filing_case_intake_spouse_invitation"."accepted_at" < "tax_filing_case_intake_spouse_invitation"."expires_at"))
    AND ("tax_filing_case_intake_spouse_invitation"."revoked_at" IS NULL OR (isfinite("tax_filing_case_intake_spouse_invitation"."revoked_at") AND "tax_filing_case_intake_spouse_invitation"."revoked_at" >= "tax_filing_case_intake_spouse_invitation"."issued_at"
      AND ("tax_filing_case_intake_spouse_invitation"."accepted_at" IS NULL OR "tax_filing_case_intake_spouse_invitation"."revoked_at" >= "tax_filing_case_intake_spouse_invitation"."accepted_at"))))
);
--> statement-breakpoint
CREATE TABLE "tax_filing_case_intake_spouse_invitation_command" (
	"actor_user_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"actor_session_id" text NOT NULL,
	"operation" text NOT NULL,
	"tax_filing_case_id" uuid NOT NULL,
	"invitation_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"outcome" jsonb,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "intake_spouse_invite_command_pk" PRIMARY KEY("actor_user_id","request_id"),
	CONSTRAINT "intake_spouse_invite_command_operation_ck" CHECK ("tax_filing_case_intake_spouse_invitation_command"."operation" IN ('issue', 'accept', 'revoke', 'save')),
	CONSTRAINT "intake_spouse_invite_command_session_ck" CHECK (octet_length("tax_filing_case_intake_spouse_invitation_command"."actor_session_id") BETWEEN 1 AND 256
    AND "tax_filing_case_intake_spouse_invitation_command"."actor_session_id" ~ '^[!-~]+$'),
	CONSTRAINT "intake_spouse_invite_command_hash_ck" CHECK ("tax_filing_case_intake_spouse_invitation_command"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_spouse_invite_command_outcome_ck" CHECK (
    ("tax_filing_case_intake_spouse_invitation_command"."operation" <> 'save' AND "tax_filing_case_intake_spouse_invitation_command"."outcome" IS NULL)
    OR ("tax_filing_case_intake_spouse_invitation_command"."operation" = 'save' AND "tax_filing_case_intake_spouse_invitation_command"."outcome" IS NOT NULL
      AND jsonb_typeof("tax_filing_case_intake_spouse_invitation_command"."outcome") = 'object' AND octet_length("tax_filing_case_intake_spouse_invitation_command"."outcome"::text) <= 524288
      AND "tax_filing_case_intake_spouse_invitation_command"."outcome" ?& ARRAY['revision', 'updatedAt', 'spouseIncome']
      AND "tax_filing_case_intake_spouse_invitation_command"."outcome" - ARRAY['revision', 'updatedAt', 'spouseIncome'] = '{}'::jsonb
      AND jsonb_typeof("tax_filing_case_intake_spouse_invitation_command"."outcome"->'revision') = 'number'
      AND ("tax_filing_case_intake_spouse_invitation_command"."outcome"->>'revision') ~ '^[1-9][0-9]{0,9}$'
      AND jsonb_typeof("tax_filing_case_intake_spouse_invitation_command"."outcome"->'updatedAt') = 'string'
      AND jsonb_typeof("tax_filing_case_intake_spouse_invitation_command"."outcome"->'spouseIncome') = 'object')
  ),
	CONSTRAINT "intake_spouse_invite_command_time_ck" CHECK (isfinite("tax_filing_case_intake_spouse_invitation_command"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_invitation" ADD CONSTRAINT "intake_spouse_invite_case_fk" FOREIGN KEY ("tax_filing_case_id") REFERENCES "public"."tax_filing_case_intake"("tax_filing_case_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_invitation" ADD CONSTRAINT "intake_spouse_invite_intended_fk" FOREIGN KEY ("intended_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_invitation" ADD CONSTRAINT "intake_spouse_invite_issuer_fk" FOREIGN KEY ("issued_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_invitation" ADD CONSTRAINT "intake_spouse_invite_acceptor_fk" FOREIGN KEY ("accepted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_invitation" ADD CONSTRAINT "intake_spouse_invite_revoker_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_invitation_command" ADD CONSTRAINT "intake_spouse_invite_command_actor_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_filing_case_intake_spouse_invitation_command" ADD CONSTRAINT "intake_spouse_invite_command_invite_fk" FOREIGN KEY ("tax_filing_case_id","invitation_id") REFERENCES "public"."tax_filing_case_intake_spouse_invitation"("tax_filing_case_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "intake_spouse_invite_token_uq" ON "tax_filing_case_intake_spouse_invitation" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "intake_spouse_invite_unrevoked_case_uq" ON "tax_filing_case_intake_spouse_invitation" USING btree ("tax_filing_case_id") WHERE "tax_filing_case_intake_spouse_invitation"."revoked_at" IS NULL;--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_intake_spouse_invitation,
  public.tax_filing_case_intake_spouse_invitation_command FROM PUBLIC;

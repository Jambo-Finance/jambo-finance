CREATE TABLE "tax_filing_case_preparation_fee_grant" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_revision" integer NOT NULL,
	"scope" text NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "prep_fee_grant_scope_ck" CHECK ("tax_filing_case_preparation_fee_grant"."scope" IN ('issue', 'reconcile') AND "tax_filing_case_preparation_fee_grant"."membership_revision" > 0),
	CONSTRAINT "prep_fee_grant_time_ck" CHECK (isfinite("tax_filing_case_preparation_fee_grant"."granted_at") AND isfinite("tax_filing_case_preparation_fee_grant"."expires_at") AND "tax_filing_case_preparation_fee_grant"."expires_at" > "tax_filing_case_preparation_fee_grant"."granted_at"
    AND ("tax_filing_case_preparation_fee_grant"."revoked_at" IS NULL OR (isfinite("tax_filing_case_preparation_fee_grant"."revoked_at") AND "tax_filing_case_preparation_fee_grant"."revoked_at" >= "tax_filing_case_preparation_fee_grant"."granted_at")))
);

--> statement-breakpoint
CREATE TABLE "tax_filing_case_preparation_fee_agreement" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"return_version_id" uuid NOT NULL,
	"review_revision" integer NOT NULL,
	"payer_user_id" text NOT NULL,
	"payer_access_revision" integer NOT NULL,
	"payer_session_id" text NOT NULL,
	"terms_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"currency" text NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "prep_fee_agreement_details_ck" CHECK ("tax_filing_case_preparation_fee_agreement"."review_revision" > 0 AND "tax_filing_case_preparation_fee_agreement"."payer_access_revision" > 0
    AND octet_length("tax_filing_case_preparation_fee_agreement"."payer_session_id") BETWEEN 1 AND 256 AND isfinite("tax_filing_case_preparation_fee_agreement"."accepted_at")
    AND "tax_filing_case_preparation_fee_agreement"."amount_cents" BETWEEN 1 AND 9007199254740991 AND "tax_filing_case_preparation_fee_agreement"."currency" = 'USD')
);

--> statement-breakpoint
CREATE TABLE "tax_filing_case_preparation_fee_invoice" (
	"id" uuid PRIMARY KEY NOT NULL,
	"agreement_id" uuid NOT NULL,
	"provider_account_id" uuid NOT NULL,
	"provider_invoice_ref" text NOT NULL,
	"issued_by_user_id" text NOT NULL,
	"issued_by_session_id" text NOT NULL,
	"grant_id" uuid NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "prep_fee_invoice_details_ck" CHECK ("tax_filing_case_preparation_fee_invoice"."provider_invoice_ref" COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    AND octet_length("tax_filing_case_preparation_fee_invoice"."issued_by_session_id") BETWEEN 1 AND 256
    AND isfinite("tax_filing_case_preparation_fee_invoice"."issued_at") AND isfinite("tax_filing_case_preparation_fee_invoice"."recorded_at") AND "tax_filing_case_preparation_fee_invoice"."issued_at" <= "tax_filing_case_preparation_fee_invoice"."recorded_at")
);

--> statement-breakpoint
CREATE TABLE "tax_filing_case_preparation_fee_event" (
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"provider_account_id" uuid NOT NULL,
	"provider_evidence_ref" text NOT NULL,
	"sequence" integer NOT NULL,
	"status" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"currency" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"grant_id" uuid NOT NULL,
	CONSTRAINT "prep_fee_event_details_ck" CHECK ("tax_filing_case_preparation_fee_event"."provider_evidence_ref" COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    AND "tax_filing_case_preparation_fee_event"."sequence" > 0 AND "tax_filing_case_preparation_fee_event"."status" IN ('pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned')
    AND "tax_filing_case_preparation_fee_event"."amount_cents" BETWEEN 1 AND 9007199254740991 AND "tax_filing_case_preparation_fee_event"."currency" = 'USD'
    AND octet_length("tax_filing_case_preparation_fee_event"."actor_session_id") BETWEEN 1 AND 256
    AND isfinite("tax_filing_case_preparation_fee_event"."occurred_at") AND isfinite("tax_filing_case_preparation_fee_event"."recorded_at") AND "tax_filing_case_preparation_fee_event"."occurred_at" <= "tax_filing_case_preparation_fee_event"."recorded_at")
);

--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_grant_active_uq" ON "tax_filing_case_preparation_fee_grant" USING btree ("case_id","user_id","scope") WHERE "tax_filing_case_preparation_fee_grant"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_agreement_scope_uq" ON "tax_filing_case_preparation_fee_agreement" USING btree ("case_id","return_version_id","review_revision","payer_user_id","payer_access_revision","terms_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_invoice_provider_uq" ON "tax_filing_case_preparation_fee_invoice" USING btree ("provider_account_id","provider_invoice_ref");
--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_invoice_account_uq" ON "tax_filing_case_preparation_fee_invoice" USING btree ("id","provider_account_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_event_invoice_sequence_uq" ON "tax_filing_case_preparation_fee_event" USING btree ("invoice_id","sequence");
--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_event_provider_evidence_uq" ON "tax_filing_case_preparation_fee_event" USING btree ("provider_account_id","provider_evidence_ref");
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_grant" ADD CONSTRAINT "prep_fee_grant_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_grant" ADD CONSTRAINT "prep_fee_grant_user_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_grant" ADD CONSTRAINT "prep_fee_grant_issuer_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_agreement" ADD CONSTRAINT "prep_fee_agreement_case_fk" FOREIGN KEY ("case_id") REFERENCES "public"."tax_filing_case"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_agreement" ADD CONSTRAINT "prep_fee_agreement_payer_fk" FOREIGN KEY ("payer_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_agreement" ADD CONSTRAINT "prep_fee_agreement_version_fk" FOREIGN KEY ("case_id","return_version_id") REFERENCES "public"."tax_filing_case_reviewed_return_version"("case_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_agreement" ADD CONSTRAINT "prep_fee_agreement_review_fk" FOREIGN KEY ("case_id","review_revision") REFERENCES "public"."tax_filing_case_reviewed_return_event"("case_id","review_revision") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_invoice" ADD CONSTRAINT "prep_fee_invoice_agreement_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."tax_filing_case_preparation_fee_agreement"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_invoice" ADD CONSTRAINT "prep_fee_invoice_issuer_fk" FOREIGN KEY ("issued_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_invoice" ADD CONSTRAINT "prep_fee_invoice_grant_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."tax_filing_case_preparation_fee_grant"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_event" ADD CONSTRAINT "prep_fee_event_actor_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_event" ADD CONSTRAINT "prep_fee_event_grant_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."tax_filing_case_preparation_fee_grant"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_event" ADD CONSTRAINT "prep_fee_event_invoice_fk" FOREIGN KEY ("invoice_id","provider_account_id") REFERENCES "public"."tax_filing_case_preparation_fee_invoice"("id","provider_account_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "prep_fee_invoice_agreement_ix" ON "tax_filing_case_preparation_fee_invoice" USING btree ("agreement_id");
--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_preparation_fee_grant, public.tax_filing_case_preparation_fee_agreement, public.tax_filing_case_preparation_fee_invoice, public.tax_filing_case_preparation_fee_event FROM PUBLIC;

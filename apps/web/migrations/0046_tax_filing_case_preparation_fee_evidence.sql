CREATE TABLE "tax_filing_case_preparation_fee_evidence" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"action" text NOT NULL,
	"previous_id" uuid,
	"agreement_id" uuid NOT NULL,
	"invoice_id" uuid,
	"provider_account_id" uuid NOT NULL,
	"provider_invoice_ref" text NOT NULL,
	"provider_evidence_ref" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"currency" text NOT NULL,
	"status" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"verified_at" timestamp with time zone,
	"recorded_at" timestamp with time zone NOT NULL,
	"checkout_origin" text,
	"checkout_locator" text,
	"checkout_expires_at" timestamp with time zone,
	"actor_user_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"grant_id" uuid NOT NULL,
	CONSTRAINT "prep_fee_evidence_type_ck" CHECK (
    "tax_filing_case_preparation_fee_evidence"."kind" IN ('invoice', 'checkout', 'event') AND "tax_filing_case_preparation_fee_evidence"."action" IN ('verify', 'withdraw')
    AND ("tax_filing_case_preparation_fee_evidence"."previous_id" IS NULL OR "tax_filing_case_preparation_fee_evidence"."previous_id" <> "tax_filing_case_preparation_fee_evidence"."id")
    AND (("tax_filing_case_preparation_fee_evidence"."kind" = 'invoice' AND "tax_filing_case_preparation_fee_evidence"."invoice_id" IS NULL) OR ("tax_filing_case_preparation_fee_evidence"."kind" <> 'invoice' AND "tax_filing_case_preparation_fee_evidence"."invoice_id" IS NOT NULL))
    AND (("tax_filing_case_preparation_fee_evidence"."action" = 'withdraw') = ("tax_filing_case_preparation_fee_evidence"."verified_at" IS NULL))
    AND ("tax_filing_case_preparation_fee_evidence"."action" <> 'withdraw' OR "tax_filing_case_preparation_fee_evidence"."previous_id" IS NOT NULL)
    AND ("tax_filing_case_preparation_fee_evidence"."kind" = 'checkout' OR "tax_filing_case_preparation_fee_evidence"."action" = 'withdraw' OR "tax_filing_case_preparation_fee_evidence"."previous_id" IS NULL)
    AND (("tax_filing_case_preparation_fee_evidence"."kind" = 'event' AND "tax_filing_case_preparation_fee_evidence"."status" IS NOT NULL AND "tax_filing_case_preparation_fee_evidence"."status" IN ('pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned'))
      OR ("tax_filing_case_preparation_fee_evidence"."kind" <> 'event' AND "tax_filing_case_preparation_fee_evidence"."status" IS NULL))
    AND ("tax_filing_case_preparation_fee_evidence"."kind" <> 'invoice' OR "tax_filing_case_preparation_fee_evidence"."provider_evidence_ref" = "tax_filing_case_preparation_fee_evidence"."provider_invoice_ref")
  ),
	CONSTRAINT "prep_fee_evidence_value_ck" CHECK (
    "tax_filing_case_preparation_fee_evidence"."provider_invoice_ref" COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    AND "tax_filing_case_preparation_fee_evidence"."provider_evidence_ref" COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    AND "tax_filing_case_preparation_fee_evidence"."amount_cents" BETWEEN 1 AND 9007199254740991 AND "tax_filing_case_preparation_fee_evidence"."currency" = 'USD'
    AND octet_length("tax_filing_case_preparation_fee_evidence"."actor_session_id") BETWEEN 1 AND 256
    AND isfinite("tax_filing_case_preparation_fee_evidence"."occurred_at") AND isfinite("tax_filing_case_preparation_fee_evidence"."recorded_at") AND "tax_filing_case_preparation_fee_evidence"."occurred_at" <= "tax_filing_case_preparation_fee_evidence"."recorded_at"
    AND ("tax_filing_case_preparation_fee_evidence"."verified_at" IS NULL OR (isfinite("tax_filing_case_preparation_fee_evidence"."verified_at") AND "tax_filing_case_preparation_fee_evidence"."verified_at" BETWEEN "tax_filing_case_preparation_fee_evidence"."occurred_at" AND "tax_filing_case_preparation_fee_evidence"."recorded_at"))
  ),
	CONSTRAINT "prep_fee_evidence_checkout_ck" CHECK (
    (("tax_filing_case_preparation_fee_evidence"."kind" = 'checkout' AND "tax_filing_case_preparation_fee_evidence"."action" = 'verify')
      AND "tax_filing_case_preparation_fee_evidence"."checkout_origin" IS NOT NULL AND octet_length("tax_filing_case_preparation_fee_evidence"."checkout_origin") BETWEEN 9 AND 253
      AND "tax_filing_case_preparation_fee_evidence"."checkout_origin" LIKE 'https://%'
      AND "tax_filing_case_preparation_fee_evidence"."checkout_locator" IS NOT NULL AND "tax_filing_case_preparation_fee_evidence"."checkout_locator" COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
      AND "tax_filing_case_preparation_fee_evidence"."checkout_expires_at" IS NOT NULL AND isfinite("tax_filing_case_preparation_fee_evidence"."checkout_expires_at") AND "tax_filing_case_preparation_fee_evidence"."checkout_expires_at" > "tax_filing_case_preparation_fee_evidence"."recorded_at")
    OR (("tax_filing_case_preparation_fee_evidence"."kind" <> 'checkout' OR "tax_filing_case_preparation_fee_evidence"."action" <> 'verify')
      AND "tax_filing_case_preparation_fee_evidence"."checkout_origin" IS NULL AND "tax_filing_case_preparation_fee_evidence"."checkout_locator" IS NULL AND "tax_filing_case_preparation_fee_evidence"."checkout_expires_at" IS NULL)
  )
);
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_evidence" ADD CONSTRAINT "prep_fee_evidence_previous_fk" FOREIGN KEY ("previous_id") REFERENCES "public"."tax_filing_case_preparation_fee_evidence"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_evidence" ADD CONSTRAINT "prep_fee_evidence_agreement_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."tax_filing_case_preparation_fee_agreement"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_evidence" ADD CONSTRAINT "prep_fee_evidence_invoice_fk" FOREIGN KEY ("invoice_id","provider_account_id") REFERENCES "public"."tax_filing_case_preparation_fee_invoice"("id","provider_account_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_evidence" ADD CONSTRAINT "prep_fee_evidence_actor_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_preparation_fee_evidence" ADD CONSTRAINT "prep_fee_evidence_grant_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."tax_filing_case_preparation_fee_grant"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_evidence_successor_uq" ON "tax_filing_case_preparation_fee_evidence" USING btree ("previous_id") WHERE "tax_filing_case_preparation_fee_evidence"."previous_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_evidence_provider_uq" ON "tax_filing_case_preparation_fee_evidence" USING btree ("provider_account_id","kind","provider_evidence_ref") WHERE "tax_filing_case_preparation_fee_evidence"."action" = 'verify';
--> statement-breakpoint
CREATE UNIQUE INDEX "prep_fee_evidence_checkout_root_uq" ON "tax_filing_case_preparation_fee_evidence" USING btree ("invoice_id") WHERE "tax_filing_case_preparation_fee_evidence"."kind" = 'checkout' AND "tax_filing_case_preparation_fee_evidence"."previous_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "prep_fee_evidence_checkout_ix" ON "tax_filing_case_preparation_fee_evidence" USING btree ("invoice_id") WHERE "tax_filing_case_preparation_fee_evidence"."kind" = 'checkout';
--> statement-breakpoint
REVOKE ALL ON public.tax_filing_case_preparation_fee_evidence FROM PUBLIC;

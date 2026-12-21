ALTER TABLE "tax_filing_preparation_quote_event" DROP CONSTRAINT "preparation_quote_chain_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" DROP CONSTRAINT "preparation_quote_terms_ck";
--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_quote_price_uq" ON "tax_filing_preparation_quote_event" USING btree ("case_id","revision") WHERE "tax_filing_preparation_quote_event"."kind" IN ('proposal', 'founder-offer');
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" ADD CONSTRAINT "preparation_quote_chain_ck" CHECK (
    CASE "tax_filing_preparation_quote_event"."kind"
      WHEN 'proposal' THEN "tax_filing_preparation_quote_event"."previous_id" IS NULL AND "tax_filing_preparation_quote_event"."previous_kind" IS NULL AND "tax_filing_preparation_quote_event"."actor_user_id" = "tax_filing_preparation_quote_event"."proposer_user_id"
      WHEN 'founder-offer' THEN "tax_filing_preparation_quote_event"."previous_id" IS NULL AND "tax_filing_preparation_quote_event"."previous_kind" IS NULL AND "tax_filing_preparation_quote_event"."actor_user_id" = "tax_filing_preparation_quote_event"."proposer_user_id"
      WHEN 'approval' THEN "tax_filing_preparation_quote_event"."previous_id" IS NOT NULL AND "tax_filing_preparation_quote_event"."previous_kind" IS NOT DISTINCT FROM 'proposal'
        AND "tax_filing_preparation_quote_event"."actor_user_id" NOT IN ("tax_filing_preparation_quote_event"."proposer_user_id", "tax_filing_preparation_quote_event"."payer_user_id")
      WHEN 'acceptance' THEN "tax_filing_preparation_quote_event"."previous_id" IS NOT NULL AND "tax_filing_preparation_quote_event"."previous_kind" IS NOT NULL
        AND "tax_filing_preparation_quote_event"."previous_kind" IN ('approval', 'founder-offer')
        AND "tax_filing_preparation_quote_event"."actor_user_id" = "tax_filing_preparation_quote_event"."payer_user_id" AND "tax_filing_preparation_quote_event"."authority_revision" = "tax_filing_preparation_quote_event"."payer_access_revision"
      ELSE FALSE
    END);
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_quote_event" ADD CONSTRAINT "preparation_quote_terms_ck" CHECK (
    CASE WHEN "tax_filing_preparation_quote_event"."kind" IN ('proposal', 'founder-offer') THEN
      "tax_filing_preparation_quote_event"."amount_cents" IS NOT NULL AND "tax_filing_preparation_quote_event"."amount_cents" BETWEEN 1 AND 9007199254740991
      AND "tax_filing_preparation_quote_event"."currency" IS NOT DISTINCT FROM 'USD' AND "tax_filing_preparation_quote_event"."terms_id" IS NOT NULL
      AND "tax_filing_preparation_quote_event"."terms_text" IS NOT NULL AND "tax_filing_preparation_quote_event"."terms_text" ~ '[^[:space:]]'
      AND "tax_filing_preparation_quote_event"."terms_sha256" IS NOT NULL AND "tax_filing_preparation_quote_event"."terms_sha256" = encode(sha256(convert_to("tax_filing_preparation_quote_event"."terms_text", 'UTF8')), 'hex')
    ELSE "tax_filing_preparation_quote_event"."amount_cents" IS NULL AND "tax_filing_preparation_quote_event"."currency" IS NULL AND "tax_filing_preparation_quote_event"."terms_id" IS NULL
      AND "tax_filing_preparation_quote_event"."terms_text" IS NULL AND "tax_filing_preparation_quote_event"."terms_sha256" IS NULL
    END);

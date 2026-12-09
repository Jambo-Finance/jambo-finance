ALTER TABLE "tax_filing_preparation_fact_review" DROP CONSTRAINT "preparation_fact_review_scope_ck";--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review_grant" DROP CONSTRAINT "preparation_fact_grant_scope_ck";--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD CONSTRAINT "preparation_fact_review_scope_ck" CHECK ("tax_filing_preparation_fact_review"."person" = 'primary' AND "tax_filing_preparation_fact_review"."form_number" BETWEEN 1 AND 100
    AND octet_length("tax_filing_preparation_fact_review"."source_id") BETWEEN 1 AND 256 AND "tax_filing_preparation_fact_review"."source_id" ~ '[^[:space:]]');--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review_grant" ADD CONSTRAINT "preparation_fact_grant_scope_ck" CHECK ("tax_filing_preparation_fact_review_grant"."membership_revision" > 0 AND "tax_filing_preparation_fact_review_grant"."person" = 'primary'
    AND "tax_filing_preparation_fact_review_grant"."form_number" BETWEEN 1 AND 100 AND octet_length("tax_filing_preparation_fact_review_grant"."source_id") BETWEEN 1 AND 256 AND "tax_filing_preparation_fact_review_grant"."source_id" ~ '[^[:space:]]'
    AND ("tax_filing_preparation_fact_review_grant"."can_record" OR "tax_filing_preparation_fact_review_grant"."can_correct" OR "tax_filing_preparation_fact_review_grant"."can_approve"));

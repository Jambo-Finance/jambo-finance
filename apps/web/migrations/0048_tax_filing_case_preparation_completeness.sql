ALTER TABLE "tax_filing_preparation_action" DROP CONSTRAINT "preparation_action_operation_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" DROP CONSTRAINT "preparation_action_payload_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "preparation_action_operation_ck" CHECK (
    "tax_filing_preparation_action"."operation" IN ('pickup', 'approve', 'decline', 'withdraw', 'activateBackup', 'join', 'takeOver', 'reassign', 'admitFacts', 'confirmCompleteness')
    AND CASE WHEN "tax_filing_preparation_action"."operation" IN ('takeOver', 'reassign')
      THEN "tax_filing_preparation_action"."target_user_id" IS NOT NULL AND "tax_filing_preparation_action"."input_id" <> "tax_filing_preparation_action"."pickup_id"
      ELSE "tax_filing_preparation_action"."target_user_id" IS NULL AND ("tax_filing_preparation_action"."operation" IN ('pickup', 'admitFacts', 'confirmCompleteness') OR "tax_filing_preparation_action"."input_id" = "tax_filing_preparation_action"."pickup_id")
    END
  );
--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "preparation_action_payload_ck" CHECK (
    ("tax_filing_preparation_action"."operation" IN ('admitFacts', 'confirmCompleteness') AND "tax_filing_preparation_action"."payload_hash" IS NOT NULL AND "tax_filing_preparation_action"."payload_hash" ~ '^[0-9a-f]{64}$')
    OR ("tax_filing_preparation_action"."operation" NOT IN ('admitFacts', 'confirmCompleteness') AND "tax_filing_preparation_action"."payload_hash" IS NULL));

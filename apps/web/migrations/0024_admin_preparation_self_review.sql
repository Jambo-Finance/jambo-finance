ALTER TABLE "tax_filing_preparation_action" DROP CONSTRAINT "preparation_action_operation_ck";--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" DROP CONSTRAINT "preparation_case_distinct_approvers_ck";--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ALTER COLUMN "backup_approver_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ALTER COLUMN "qualification_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD COLUMN "payload_hash" text;--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD COLUMN "review_mode" text DEFAULT 'delegated' NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD COLUMN "eligibility_kind" text DEFAULT 'enrolled-senior' NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "preparation_action_payload_ck" CHECK (
    ("tax_filing_preparation_action"."operation" = 'admitFacts' AND "tax_filing_preparation_action"."payload_hash" IS NOT NULL AND "tax_filing_preparation_action"."payload_hash" ~ '^[0-9a-f]{64}$')
    OR ("tax_filing_preparation_action"."operation" <> 'admitFacts' AND "tax_filing_preparation_action"."payload_hash" IS NULL));--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_action" ADD CONSTRAINT "preparation_action_operation_ck" CHECK (
    "tax_filing_preparation_action"."operation" IN ('pickup', 'approve', 'decline', 'withdraw', 'activateBackup', 'join', 'takeOver', 'reassign', 'admitFacts')
    AND CASE WHEN "tax_filing_preparation_action"."operation" IN ('takeOver', 'reassign')
      THEN "tax_filing_preparation_action"."target_user_id" IS NOT NULL AND "tax_filing_preparation_action"."input_id" <> "tax_filing_preparation_action"."pickup_id"
      ELSE "tax_filing_preparation_action"."target_user_id" IS NULL AND ("tax_filing_preparation_action"."operation" IN ('pickup', 'admitFacts') OR "tax_filing_preparation_action"."input_id" = "tax_filing_preparation_action"."pickup_id")
    END
  );--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_case" ADD CONSTRAINT "preparation_case_distinct_approvers_ck" CHECK (
    ("tax_filing_preparation_case"."review_mode" = 'delegated' AND "tax_filing_preparation_case"."backup_approver_id" IS NOT NULL
      AND "tax_filing_preparation_case"."primary_approver_id" <> "tax_filing_preparation_case"."backup_approver_id")
    OR ("tax_filing_preparation_case"."review_mode" = 'admin-self-review' AND "tax_filing_preparation_case"."backup_approver_id" IS NULL
      AND "tax_filing_preparation_case"."primary_approver_id" = "tax_filing_preparation_case"."operations_user_id"));--> statement-breakpoint
ALTER TABLE "tax_filing_preparation_fact_review" ADD CONSTRAINT "preparation_fact_review_eligibility_ck" CHECK (
    ("tax_filing_preparation_fact_review"."eligibility_kind" = 'enrolled-senior' AND "tax_filing_preparation_fact_review"."qualification_id" IS NOT NULL)
    OR ("tax_filing_preparation_fact_review"."eligibility_kind" = 'admitted-admin' AND "tax_filing_preparation_fact_review"."qualification_id" IS NULL));

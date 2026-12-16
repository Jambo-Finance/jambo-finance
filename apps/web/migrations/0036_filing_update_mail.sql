ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_kind_ck";--> statement-breakpoint
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_domain_ck";--> statement-breakpoint
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_return_review_ck";--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_kind_ck" CHECK ("mail_delivery"."kind" IN ('proof-code','received','staff-reply','resolved','support-queue','case-reply','case-support-queue','review-ready','replacement-needed','filing-update'));--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_domain_ck" CHECK (
    ("mail_delivery"."kind" = 'case-reply' AND "mail_delivery"."ticket_id" IS NULL AND "mail_delivery"."tax_filing_case_id" IS NOT NULL
      AND "mail_delivery"."case_message_id" IS NOT NULL AND "mail_delivery"."membership_revision" IS NOT NULL AND "mail_delivery"."membership_revision" > 0
      AND "mail_delivery"."requester_user_id" IS NOT NULL AND "mail_delivery"."requester_guest_id" IS NULL
      AND "mail_delivery"."case_payload_hash" IS NOT NULL AND "mail_delivery"."case_payload_hash" ~ '^[0-9a-f]{64}$')
    OR ("mail_delivery"."kind" = 'case-support-queue' AND "mail_delivery"."ticket_id" IS NULL AND "mail_delivery"."tax_filing_case_id" IS NOT NULL
      AND "mail_delivery"."source_id" = "mail_delivery"."tax_filing_case_id" AND "mail_delivery"."case_message_id" IS NOT NULL
      AND "mail_delivery"."membership_revision" IS NULL AND "mail_delivery"."case_payload_hash" IS NULL)
    OR ("mail_delivery"."kind" IN ('review-ready','replacement-needed','filing-update') AND "mail_delivery"."ticket_id" IS NULL AND "mail_delivery"."tax_filing_case_id" IS NOT NULL
      AND "mail_delivery"."case_message_id" IS NULL AND "mail_delivery"."membership_revision" IS NOT NULL AND "mail_delivery"."membership_revision" > 0
      AND "mail_delivery"."requester_user_id" IS NOT NULL AND "mail_delivery"."requester_guest_id" IS NULL AND "mail_delivery"."case_payload_hash" IS NULL)
    OR ("mail_delivery"."kind" NOT IN ('case-reply','case-support-queue','review-ready','replacement-needed','filing-update') AND "mail_delivery"."ticket_id" IS NOT NULL AND "mail_delivery"."tax_filing_case_id" IS NULL
      AND "mail_delivery"."case_message_id" IS NULL AND "mail_delivery"."membership_revision" IS NULL AND "mail_delivery"."case_payload_hash" IS NULL));--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_return_review_ck" CHECK (("mail_delivery"."kind" = 'review-ready' AND "mail_delivery"."case_return_review_event_id" IS NOT NULL
        AND "mail_delivery"."case_return_version_id" IS NOT NULL AND "mail_delivery"."case_return_review_revision" IS NOT NULL
        AND "mail_delivery"."case_return_review_revision" > 0 AND "mail_delivery"."case_return_client_grant_id" IS NOT NULL)
      OR ("mail_delivery"."kind" = 'filing-update' AND "mail_delivery"."case_return_review_event_id" IS NULL
        AND "mail_delivery"."case_return_version_id" IS NULL AND "mail_delivery"."case_return_review_revision" IS NULL
        AND "mail_delivery"."case_return_client_grant_id" IS NOT NULL)
      OR ("mail_delivery"."kind" NOT IN ('review-ready','filing-update') AND "mail_delivery"."case_return_review_event_id" IS NULL
        AND "mail_delivery"."case_return_version_id" IS NULL AND "mail_delivery"."case_return_review_revision" IS NULL
        AND "mail_delivery"."case_return_client_grant_id" IS NULL));

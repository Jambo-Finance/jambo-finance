-- Register after the reviewed mail migration chain before activating the Web producer.
-- The existing (kind, source_id) unique index allows one notice per tax filing case.
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_kind_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_domain_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_recipient_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_kind_ck" CHECK (
  "mail_delivery"."kind" IN ('proof-code','received','staff-reply','resolved','support-queue','case-reply','case-support-queue'));
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_domain_ck" CHECK (
    ("mail_delivery"."kind" = 'case-reply' AND "mail_delivery"."ticket_id" IS NULL AND "mail_delivery"."tax_filing_case_id" IS NOT NULL
      AND "mail_delivery"."case_message_id" IS NOT NULL AND "mail_delivery"."membership_revision" IS NOT NULL AND "mail_delivery"."membership_revision" > 0
      AND "mail_delivery"."requester_user_id" IS NOT NULL AND "mail_delivery"."requester_guest_id" IS NULL
      AND "mail_delivery"."case_payload_hash" IS NOT NULL AND "mail_delivery"."case_payload_hash" ~ '^[0-9a-f]{64}$')
    OR ("mail_delivery"."kind" = 'case-support-queue' AND "mail_delivery"."ticket_id" IS NULL AND "mail_delivery"."tax_filing_case_id" IS NOT NULL
      AND "mail_delivery"."source_id" = "mail_delivery"."tax_filing_case_id" AND "mail_delivery"."case_message_id" IS NOT NULL
      AND "mail_delivery"."membership_revision" IS NULL AND "mail_delivery"."case_payload_hash" IS NULL)
    OR ("mail_delivery"."kind" NOT IN ('case-reply','case-support-queue') AND "mail_delivery"."ticket_id" IS NOT NULL
      AND "mail_delivery"."tax_filing_case_id" IS NULL AND "mail_delivery"."case_message_id" IS NULL
      AND "mail_delivery"."membership_revision" IS NULL AND "mail_delivery"."case_payload_hash" IS NULL));
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_recipient_ck" CHECK (
    ("mail_delivery"."kind" IN ('support-queue','case-support-queue') AND "mail_delivery"."requester_user_id" IS NULL
      AND "mail_delivery"."requester_guest_id" IS NULL AND "mail_delivery"."recipient_email" = 'support@jambofinance.com')
    OR ("mail_delivery"."kind" NOT IN ('support-queue','case-support-queue')
      AND (("mail_delivery"."requester_user_id" IS NOT NULL AND "mail_delivery"."requester_guest_id" IS NULL)
        OR ("mail_delivery"."requester_user_id" IS NULL AND "mail_delivery"."requester_guest_id" IS NOT NULL))));

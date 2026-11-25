ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_kind_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_recipient_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_kind_ck" CHECK ("mail_delivery"."kind" IN ('proof-code','received','staff-reply','resolved','support-queue','case-reply'));
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_recipient_ck" CHECK (("mail_delivery"."kind" = 'support-queue' AND "mail_delivery"."requester_user_id" IS NULL AND "mail_delivery"."requester_guest_id" IS NULL
      AND "mail_delivery"."recipient_email" = 'support@jambofinance.com')
    OR ("mail_delivery"."kind" <> 'support-queue' AND (("mail_delivery"."requester_user_id" IS NOT NULL AND "mail_delivery"."requester_guest_id" IS NULL)
      OR ("mail_delivery"."requester_user_id" IS NULL AND "mail_delivery"."requester_guest_id" IS NOT NULL))));

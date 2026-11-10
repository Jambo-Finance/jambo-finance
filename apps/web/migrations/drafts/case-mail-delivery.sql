-- Draft additive mail_delivery upgrade from the frozen General baseline. Never registered/applied.
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_kind_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_payload_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_ciphertext_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" DROP CONSTRAINT "mail_delivery_purge_ck";
--> statement-breakpoint
ALTER TABLE "mail_delivery" ALTER COLUMN "ticket_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD COLUMN "tax_filing_case_id" uuid;
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD COLUMN "case_message_id" uuid;
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD COLUMN "membership_revision" integer;
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD COLUMN "case_payload_hash" text;
--> statement-breakpoint
CREATE UNIQUE INDEX "mail_delivery_case_recipient_uq" ON "mail_delivery" USING btree ("case_message_id","requester_user_id") WHERE "mail_delivery"."kind" = 'case-reply';
--> statement-breakpoint
CREATE INDEX "mail_delivery_case_expiry_ix" ON "mail_delivery" USING btree ("expires_at","id") WHERE "mail_delivery"."kind" = 'case-reply' AND "mail_delivery"."encrypted_payload" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_domain_ck" CHECK (
    ("mail_delivery"."kind" = 'case-reply' AND "mail_delivery"."ticket_id" IS NULL AND "mail_delivery"."tax_filing_case_id" IS NOT NULL
      AND "mail_delivery"."case_message_id" IS NOT NULL AND "mail_delivery"."membership_revision" IS NOT NULL AND "mail_delivery"."membership_revision" > 0
      AND "mail_delivery"."requester_user_id" IS NOT NULL AND "mail_delivery"."requester_guest_id" IS NULL
      AND "mail_delivery"."case_payload_hash" IS NOT NULL AND "mail_delivery"."case_payload_hash" ~ '^[0-9a-f]{64}$')
    OR ("mail_delivery"."kind" != 'case-reply' AND "mail_delivery"."ticket_id" IS NOT NULL AND "mail_delivery"."tax_filing_case_id" IS NULL
      AND "mail_delivery"."case_message_id" IS NULL AND "mail_delivery"."membership_revision" IS NULL AND "mail_delivery"."case_payload_hash" IS NULL));
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_kind_ck" CHECK ("mail_delivery"."kind" IN ('proof-code','received','staff-reply','resolved','case-reply'));
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_payload_ck" CHECK (("mail_delivery"."kind" = 'proof-code' AND "mail_delivery"."requester_guest_id" IS NOT NULL
    AND "mail_delivery"."challenge_generation" IS NOT NULL AND "mail_delivery"."challenge_generation" > 0 AND "mail_delivery"."expires_at" IS NOT NULL
    AND ("mail_delivery"."encrypted_payload" IS NOT NULL OR "mail_delivery"."payload_purged_at" IS NOT NULL))
    OR ("mail_delivery"."kind" = 'case-reply' AND "mail_delivery"."challenge_generation" IS NULL AND "mail_delivery"."expires_at" IS NOT NULL
      AND "mail_delivery"."expires_at" > "mail_delivery"."created_at" AND "mail_delivery"."expires_at" <= "mail_delivery"."created_at" + interval '7 days'
      AND ("mail_delivery"."encrypted_payload" IS NOT NULL OR "mail_delivery"."payload_purged_at" IS NOT NULL))
    OR ("mail_delivery"."kind" NOT IN ('proof-code','case-reply') AND "mail_delivery"."challenge_generation" IS NULL AND "mail_delivery"."expires_at" IS NULL AND "mail_delivery"."encrypted_payload" IS NULL));
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_ciphertext_ck" CHECK ("mail_delivery"."encrypted_payload" IS NULL
    OR ("mail_delivery"."kind" = 'case-reply' AND octet_length("mail_delivery"."encrypted_payload") <= 786432)
    OR ("mail_delivery"."kind" != 'case-reply' AND octet_length("mail_delivery"."encrypted_payload") <= 256));
--> statement-breakpoint
ALTER TABLE "mail_delivery" ADD CONSTRAINT "mail_delivery_purge_ck" CHECK (
    ("mail_delivery"."kind" NOT IN ('proof-code','case-reply') AND "mail_delivery"."payload_purged_at" IS NULL AND "mail_delivery"."payload_purge_reason" IS NULL)
    OR ("mail_delivery"."kind" IN ('proof-code','case-reply') AND "mail_delivery"."encrypted_payload" IS NOT NULL AND "mail_delivery"."payload_purged_at" IS NULL
      AND "mail_delivery"."payload_purge_reason" IS NULL AND "mail_delivery"."state" NOT IN ('accepted','skipped'))
    OR ("mail_delivery"."kind" IN ('proof-code','case-reply') AND "mail_delivery"."encrypted_payload" IS NULL AND "mail_delivery"."payload_purged_at" IS NOT NULL
      AND "mail_delivery"."payload_purge_reason" IS NOT NULL AND (
        ("mail_delivery"."payload_purge_reason" = 'accepted' AND "mail_delivery"."state" = 'accepted')
        OR ("mail_delivery"."payload_purge_reason" = 'skipped' AND "mail_delivery"."state" = 'skipped')
        OR ("mail_delivery"."payload_purge_reason" = 'expired' AND "mail_delivery"."expires_at" <= "mail_delivery"."payload_purged_at")
        OR ("mail_delivery"."kind" = 'proof-code' AND "mail_delivery"."payload_purge_reason" = 'consumed'))));

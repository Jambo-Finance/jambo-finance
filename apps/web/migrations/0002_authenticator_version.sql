ALTER TABLE "user" ADD COLUMN "authenticator_version" text;--> statement-breakpoint
ALTER TABLE "verification" ADD COLUMN "authenticator_version" text;--> statement-breakpoint
-- Reviewed data backfill after the generated nullable-column additions.
-- Existing challenges stay unbound and require a fresh sign-in.
UPDATE "user"
SET "authenticator_version" = gen_random_uuid()::text
WHERE "authenticator_version" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "two_factor"
    WHERE "two_factor"."user_id" = "user"."id"
  );

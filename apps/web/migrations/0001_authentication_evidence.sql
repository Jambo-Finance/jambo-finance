ALTER TABLE "session" ADD COLUMN "factor_method" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "factor_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "recovery_codes_version" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "recovery_codes_acknowledged_version" text;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_factor_method_check" CHECK ("session"."factor_method" IS NULL OR
        "session"."factor_method" IN ('totp', 'passkey', 'recovery-code'));--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_factor_evidence_check" CHECK (("session"."factor_method" IS NULL) =
        ("session"."factor_verified_at" IS NULL));--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_recovery_codes_acknowledgement_check" CHECK ("user"."recovery_codes_acknowledged_version" IS NULL OR (
        "user"."recovery_codes_version" IS NOT NULL
        AND "user"."recovery_codes_acknowledged_version" = "user"."recovery_codes_version"
      ));
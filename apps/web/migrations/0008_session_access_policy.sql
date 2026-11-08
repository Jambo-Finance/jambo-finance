CREATE TABLE "sign_in_policy" (
	"sign_in_id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"signed_in_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	"locked_at" timestamp with time zone,
	"revision" uuid NOT NULL,
	CONSTRAINT "sign_in_policy_time_check" CHECK (
    isfinite("sign_in_policy"."signed_in_at") AND isfinite("sign_in_policy"."absolute_expires_at")
    AND isfinite("sign_in_policy"."last_activity_at")
    AND "sign_in_policy"."absolute_expires_at" > "sign_in_policy"."signed_in_at"
    AND "sign_in_policy"."absolute_expires_at" <= "sign_in_policy"."signed_in_at" + interval '8 hours'
    AND "sign_in_policy"."last_activity_at" >= "sign_in_policy"."signed_in_at"
    AND "sign_in_policy"."last_activity_at" < "sign_in_policy"."absolute_expires_at"
    AND ("sign_in_policy"."locked_at" IS NULL OR (
      isfinite("sign_in_policy"."locked_at") AND "sign_in_policy"."locked_at" >= "sign_in_policy"."signed_in_at"
      AND "sign_in_policy"."locked_at" < "sign_in_policy"."absolute_expires_at"
    ))
  )
);
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "factor_authenticator_version" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "factor_recovery_codes_version" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "factor_passkey_id" text;--> statement-breakpoint
ALTER TABLE "sign_in_policy" ADD CONSTRAINT "sign_in_policy_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sign_in_policy_user_idx" ON "sign_in_policy" USING btree ("user_id");--> statement-breakpoint
-- Existing proof has no generation/credential provenance. Do not guess it or
-- manufacture activity windows for legacy sessions: a full sign-in is required.
UPDATE "session" SET "factor_method" = NULL, "factor_verified_at" = NULL
WHERE "factor_method" IS NOT NULL OR "factor_verified_at" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_factor_binding_check" CHECK ((
        "session"."factor_method" IS NULL
        AND "session"."factor_authenticator_version" IS NULL
        AND "session"."factor_recovery_codes_version" IS NULL
        AND "session"."factor_passkey_id" IS NULL
      ) OR (
        "session"."factor_method" IS NOT NULL AND "session"."factor_method" = 'totp'
        AND "session"."factor_authenticator_version" IS NOT NULL
        AND "session"."factor_recovery_codes_version" IS NULL
        AND "session"."factor_passkey_id" IS NULL
      ) OR (
        "session"."factor_method" IS NOT NULL AND "session"."factor_method" = 'recovery-code'
        AND "session"."factor_authenticator_version" IS NOT NULL
        AND "session"."factor_recovery_codes_version" IS NOT NULL
        AND "session"."factor_passkey_id" IS NULL
      ) OR (
        "session"."factor_method" IS NOT NULL AND "session"."factor_method" = 'passkey'
        AND "session"."factor_authenticator_version" IS NULL
        AND "session"."factor_recovery_codes_version" IS NULL
        AND "session"."factor_passkey_id" IS NOT NULL
      ));

CREATE TABLE "session_reference" (
	"token_fingerprint" text PRIMARY KEY NOT NULL,
	"native_session_id" text NOT NULL,
	"user_id" text NOT NULL,
	"sign_in_id" uuid NOT NULL,
	"retain_until" timestamp with time zone NOT NULL,
	CONSTRAINT "session_reference_native_session_id_unique" UNIQUE("native_session_id"),
	CONSTRAINT "session_reference_fingerprint_check" CHECK ("session_reference"."token_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "session_reference_native_session_id_check" CHECK (char_length(btrim("session_reference"."native_session_id")) > 0),
	CONSTRAINT "session_reference_retention_finite_check" CHECK (isfinite("session_reference"."retain_until"))
);
--> statement-breakpoint
ALTER TABLE "session_reference" ADD CONSTRAINT "session_reference_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_reference_user_sign_in_idx" ON "session_reference" USING btree ("user_id","sign_in_id");--> statement-breakpoint
CREATE INDEX "session_reference_retention_idx" ON "session_reference" USING btree ("retain_until");
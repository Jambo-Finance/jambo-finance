CREATE TABLE "staff_push_subscription" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" text NOT NULL,
  "session_id" text NOT NULL,
  "membership_revision" integer NOT NULL,
  "endpoint" text NOT NULL,
  "p256dh" text NOT NULL,
  "auth" text NOT NULL,
  "locale" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "staff_push_subscription_endpoint_unique" UNIQUE("endpoint"),
  CONSTRAINT "staff_push_subscription_shape_ck" CHECK (
    "membership_revision" > 0 AND "locale" IN ('en','sw')
    AND length("session_id") BETWEEN 1 AND 256
    AND length("endpoint") BETWEEN 1 AND 2048
    AND "p256dh" ~ '^[A-Za-z0-9_-]{87}$'
    AND "auth" ~ '^[A-Za-z0-9_-]{22}$'
    AND isfinite("created_at"))
);
--> statement-breakpoint
ALTER TABLE "staff_push_subscription" ADD CONSTRAINT "staff_push_subscription_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "staff_push_subscription_user_ix" ON "staff_push_subscription" USING btree ("user_id","membership_revision");

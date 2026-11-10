CREATE TABLE "staff_workspace_membership" (
  "user_id" text PRIMARY KEY NOT NULL REFERENCES "public"."user"("id") ON DELETE restrict,
  "role" text DEFAULT 'staff' NOT NULL,
  "state" text NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "workspace_membership_role_ck" CHECK ("role" IN ('admin','staff')),
  CONSTRAINT "workspace_membership_state_ck" CHECK ("state" IN ('active','revoked')),
  CONSTRAINT "workspace_membership_revision_ck" CHECK ("revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "staff_workspace_invitation" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "email" text NOT NULL,
  "token_hash" text NOT NULL,
  "state" text DEFAULT 'pending' NOT NULL,
  "can_handle_case_conversations" boolean DEFAULT false NOT NULL,
  "invited_by_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE restrict,
  "accepted_by_user_id" text REFERENCES "public"."user"("id") ON DELETE restrict,
  "revision" integer DEFAULT 1 NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "workspace_invitation_state_ck" CHECK ("state" IN ('pending','accepted','cancelled')),
  CONSTRAINT "workspace_invitation_email_ck" CHECK ("email" = lower("email") AND octet_length("email") BETWEEN 3 AND 254),
  CONSTRAINT "workspace_invitation_hash_ck" CHECK ("token_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "workspace_invitation_revision_ck" CHECK ("revision" > 0),
  CONSTRAINT "workspace_invitation_acceptance_ck" CHECK (("state" = 'accepted') = ("accepted_by_user_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "staff_workspace_admin_removal" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "requested_by_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE restrict,
  "target_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE restrict,
  "target_membership_revision" integer NOT NULL,
  "reason" text NOT NULL,
  "state" text DEFAULT 'pending' NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "responded_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "workspace_removal_actors_ck" CHECK ("requested_by_user_id" <> "target_user_id"),
  CONSTRAINT "workspace_removal_state_ck" CHECK ("state" IN ('pending','accepted','rejected')),
  CONSTRAINT "workspace_removal_revision_ck" CHECK ("revision" > 0 AND "target_membership_revision" > 0),
  CONSTRAINT "workspace_removal_reason_ck" CHECK (octet_length("reason") BETWEEN 1 AND 1024 AND "reason" ~ '[^[:space:]]'),
  CONSTRAINT "workspace_removal_response_ck" CHECK (("state" = 'pending') = ("responded_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "staff_workspace_event" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "actor_kind" text DEFAULT 'user' NOT NULL,
  "actor_user_id" text REFERENCES "public"."user"("id") ON DELETE restrict,
  "actor_session_id" text,
  "operator_role" text,
  "target_user_id" text REFERENCES "public"."user"("id") ON DELETE restrict,
  "action" text NOT NULL,
  "request_id" uuid NOT NULL,
  "payload_hash" text NOT NULL,
  "resource_id" text NOT NULL,
  "revision" integer NOT NULL,
  "reason" text,
  "occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "workspace_event_hash_ck" CHECK ("payload_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "workspace_event_revision_ck" CHECK ("revision" > 0),
  CONSTRAINT "workspace_event_reason_ck" CHECK ("reason" IS NULL OR (octet_length("reason") BETWEEN 1 AND 1024 AND "reason" ~ '[^[:space:]]')),
  CONSTRAINT "workspace_event_actor_ck" CHECK (("actor_kind" = 'user' AND "actor_user_id" IS NOT NULL AND "actor_session_id" IS NOT NULL AND "operator_role" IS NULL AND "action" <> 'workspace.bootstrapped') OR ("actor_kind" = 'operator' AND "actor_user_id" IS NULL AND "actor_session_id" IS NULL AND "operator_role" IS NOT NULL AND octet_length("operator_role") BETWEEN 1 AND 63 AND "action" = 'workspace.bootstrapped' AND "target_user_id" IS NOT NULL)),
  CONSTRAINT "workspace_event_action_ck" CHECK ("action" IN ('workspace.bootstrapped','invitation.created','invitation.resent','invitation.cancelled','invitation.accepted','staff.revoked','admin.removal_requested','admin.removal_accepted','admin.removal_rejected'))
);
--> statement-breakpoint
CREATE INDEX "workspace_membership_list_ix" ON "staff_workspace_membership" ("role","state","user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invitation_hash_uq" ON "staff_workspace_invitation" ("token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invitation_pending_email_uq" ON "staff_workspace_invitation" ("email") WHERE "state" = 'pending';
--> statement-breakpoint
CREATE INDEX "workspace_invitation_list_ix" ON "staff_workspace_invitation" ("created_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_removal_pending_pair_uq" ON "staff_workspace_admin_removal" ("requested_by_user_id","target_user_id") WHERE "state" = 'pending';
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_event_request_uq" ON "staff_workspace_event" ("actor_user_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_event_bootstrap_target_uq" ON "staff_workspace_event" ("target_user_id") WHERE "action" = 'workspace.bootstrapped';
--> statement-breakpoint
CREATE INDEX "workspace_event_target_ix" ON "staff_workspace_event" ("target_user_id","occurred_at","id");

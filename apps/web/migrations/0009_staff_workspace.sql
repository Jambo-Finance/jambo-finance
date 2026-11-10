CREATE TABLE "staff_workspace_admin_removal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"requested_by_user_id" text NOT NULL,
	"target_user_id" text NOT NULL,
	"target_membership_revision" integer NOT NULL,
	"reason" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"responded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "workspace_removal_actors_ck" CHECK ("staff_workspace_admin_removal"."requested_by_user_id" <> "staff_workspace_admin_removal"."target_user_id"),
	CONSTRAINT "workspace_removal_state_ck" CHECK ("staff_workspace_admin_removal"."state" IN ('pending','accepted','rejected')),
	CONSTRAINT "workspace_removal_revision_ck" CHECK ("staff_workspace_admin_removal"."revision" > 0 AND "staff_workspace_admin_removal"."target_membership_revision" > 0),
	CONSTRAINT "workspace_removal_reason_ck" CHECK (octet_length("staff_workspace_admin_removal"."reason") BETWEEN 1 AND 1024 AND "staff_workspace_admin_removal"."reason" ~ '[^[:space:]]'),
	CONSTRAINT "workspace_removal_response_ck" CHECK (("staff_workspace_admin_removal"."state" = 'pending') = ("staff_workspace_admin_removal"."responded_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "staff_workspace_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_kind" text DEFAULT 'user' NOT NULL,
	"actor_user_id" text,
	"actor_session_id" text,
	"operator_role" text,
	"target_user_id" text,
	"action" text NOT NULL,
	"request_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"resource_id" text NOT NULL,
	"revision" integer NOT NULL,
	"reason" text,
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "workspace_event_hash_ck" CHECK ("staff_workspace_event"."payload_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "workspace_event_revision_ck" CHECK ("staff_workspace_event"."revision" > 0),
	CONSTRAINT "workspace_event_reason_ck" CHECK ("staff_workspace_event"."reason" IS NULL OR (octet_length("staff_workspace_event"."reason") BETWEEN 1 AND 1024 AND "staff_workspace_event"."reason" ~ '[^[:space:]]')),
	CONSTRAINT "workspace_event_actor_ck" CHECK (("staff_workspace_event"."actor_kind" = 'user' AND "staff_workspace_event"."actor_user_id" IS NOT NULL AND "staff_workspace_event"."actor_session_id" IS NOT NULL AND "staff_workspace_event"."operator_role" IS NULL AND "staff_workspace_event"."action" <> 'workspace.bootstrapped') OR ("staff_workspace_event"."actor_kind" = 'operator' AND "staff_workspace_event"."actor_user_id" IS NULL AND "staff_workspace_event"."actor_session_id" IS NULL AND "staff_workspace_event"."operator_role" IS NOT NULL AND octet_length("staff_workspace_event"."operator_role") BETWEEN 1 AND 63 AND "staff_workspace_event"."action" = 'workspace.bootstrapped' AND "staff_workspace_event"."target_user_id" IS NOT NULL)),
	CONSTRAINT "workspace_event_action_ck" CHECK ("staff_workspace_event"."action" IN ('workspace.bootstrapped','invitation.created','invitation.resent','invitation.cancelled','invitation.accepted','staff.revoked','admin.removal_requested','admin.removal_accepted','admin.removal_rejected'))
);
--> statement-breakpoint
CREATE TABLE "staff_workspace_invitation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"can_handle_case_conversations" boolean DEFAULT false NOT NULL,
	"invited_by_user_id" text NOT NULL,
	"accepted_by_user_id" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "workspace_invitation_state_ck" CHECK ("staff_workspace_invitation"."state" IN ('pending','accepted','cancelled')),
	CONSTRAINT "workspace_invitation_email_ck" CHECK ("staff_workspace_invitation"."email" = lower("staff_workspace_invitation"."email") AND octet_length("staff_workspace_invitation"."email") BETWEEN 3 AND 254),
	CONSTRAINT "workspace_invitation_hash_ck" CHECK ("staff_workspace_invitation"."token_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "workspace_invitation_revision_ck" CHECK ("staff_workspace_invitation"."revision" > 0),
	CONSTRAINT "workspace_invitation_acceptance_ck" CHECK (("staff_workspace_invitation"."state" = 'accepted') = ("staff_workspace_invitation"."accepted_by_user_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "staff_workspace_membership" (
	"user_id" text PRIMARY KEY NOT NULL,
	"role" text DEFAULT 'staff' NOT NULL,
	"state" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "workspace_membership_role_ck" CHECK ("staff_workspace_membership"."role" IN ('admin','staff')),
	CONSTRAINT "workspace_membership_state_ck" CHECK ("staff_workspace_membership"."state" IN ('active','revoked')),
	CONSTRAINT "workspace_membership_revision_ck" CHECK ("staff_workspace_membership"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "staff_workspace_admin_removal" ADD CONSTRAINT "staff_workspace_admin_removal_requested_by_user_id_user_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_workspace_admin_removal" ADD CONSTRAINT "staff_workspace_admin_removal_target_user_id_user_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_workspace_event" ADD CONSTRAINT "staff_workspace_event_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_workspace_event" ADD CONSTRAINT "staff_workspace_event_target_user_id_user_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_workspace_invitation" ADD CONSTRAINT "staff_workspace_invitation_invited_by_user_id_user_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_workspace_invitation" ADD CONSTRAINT "staff_workspace_invitation_accepted_by_user_id_user_id_fk" FOREIGN KEY ("accepted_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_workspace_membership" ADD CONSTRAINT "staff_workspace_membership_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_removal_pending_pair_uq" ON "staff_workspace_admin_removal" USING btree ("requested_by_user_id","target_user_id") WHERE "staff_workspace_admin_removal"."state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_event_request_uq" ON "staff_workspace_event" USING btree ("actor_user_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_event_bootstrap_target_uq" ON "staff_workspace_event" USING btree ("target_user_id") WHERE "staff_workspace_event"."action" = 'workspace.bootstrapped';--> statement-breakpoint
CREATE INDEX "workspace_event_target_ix" ON "staff_workspace_event" USING btree ("target_user_id","occurred_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invitation_hash_uq" ON "staff_workspace_invitation" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invitation_pending_email_uq" ON "staff_workspace_invitation" USING btree ("email") WHERE "staff_workspace_invitation"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "workspace_invitation_list_ix" ON "staff_workspace_invitation" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "workspace_membership_list_ix" ON "staff_workspace_membership" USING btree ("role","state","user_id");
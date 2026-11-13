CREATE TABLE "general_support_staff_access" (
	"user_id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'suspended' NOT NULL,
	"membership_revision" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "general_support_staff_status_ck" CHECK ("general_support_staff_access"."status" IN ('active', 'suspended')),
	CONSTRAINT "general_support_staff_membership_revision_ck" CHECK ("general_support_staff_access"."membership_revision" > 0),
	CONSTRAINT "general_support_staff_revision_ck" CHECK ("general_support_staff_access"."revision" > 0),
	CONSTRAINT "general_support_staff_time_ck" CHECK (isfinite("general_support_staff_access"."created_at") AND isfinite("general_support_staff_access"."updated_at"))
);
--> statement-breakpoint
CREATE TABLE "general_support_ticket" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"requester_user_id" text,
	"requester_guest_id" uuid,
	"requester_email" text NOT NULL,
	"subject" text NOT NULL,
	"creation_request_id" uuid NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"assignee_user_id" text,
	"assignee_role" text,
	"assignee_staff_revision" integer,
	"assignee_membership_revision" integer,
	"revision" integer DEFAULT 1 NOT NULL,
	"last_message_number" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"resolved_by_user_id" text,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "general_support_ticket_guest_pair_uq" UNIQUE("id","requester_guest_id"),
	CONSTRAINT "general_support_ticket_requester_ck" CHECK (
    ("general_support_ticket"."requester_user_id" IS NOT NULL AND "general_support_ticket"."requester_guest_id" IS NULL)
    OR ("general_support_ticket"."requester_user_id" IS NULL AND "general_support_ticket"."requester_guest_id" IS NOT NULL)
  ),
	CONSTRAINT "general_support_ticket_email_ck" CHECK (
    "general_support_ticket"."requester_email" ~ '[^[:space:]]'
    AND "general_support_ticket"."requester_email" !~ '[[:cntrl:]]'
    AND octet_length("general_support_ticket"."requester_email") <= 320
  ),
	CONSTRAINT "general_support_ticket_subject_ck" CHECK (
    "general_support_ticket"."subject" ~ '[^[:space:]]' AND octet_length("general_support_ticket"."subject") <= 512
  ),
	CONSTRAINT "general_support_ticket_status_ck" CHECK ("general_support_ticket"."status" IN ('open', 'resolved')),
	CONSTRAINT "general_support_ticket_assignee_ck" CHECK (
    ("general_support_ticket"."assignee_user_id" IS NULL AND "general_support_ticket"."assignee_role" IS NULL AND "general_support_ticket"."assignee_staff_revision" IS NULL
      AND "general_support_ticket"."assignee_membership_revision" IS NULL)
    OR ("general_support_ticket"."assignee_user_id" IS NOT NULL AND "general_support_ticket"."assignee_role" IS NOT NULL
      AND "general_support_ticket"."assignee_role" IN ('admin','staff') AND "general_support_ticket"."assignee_staff_revision" IS NOT NULL
      AND "general_support_ticket"."assignee_membership_revision" IS NOT NULL
      AND "general_support_ticket"."assignee_staff_revision" > 0 AND "general_support_ticket"."assignee_membership_revision" > 0)
  ),
	CONSTRAINT "general_support_ticket_revision_ck" CHECK ("general_support_ticket"."revision" > 0),
	CONSTRAINT "general_support_ticket_message_number_ck" CHECK ("general_support_ticket"."last_message_number" >= 0),
	CONSTRAINT "general_support_ticket_resolution_ck" CHECK (
    ("general_support_ticket"."status" = 'open' AND "general_support_ticket"."resolved_by_user_id" IS NULL AND "general_support_ticket"."resolved_at" IS NULL)
    OR ("general_support_ticket"."status" = 'resolved' AND "general_support_ticket"."resolved_by_user_id" IS NOT NULL
      AND "general_support_ticket"."resolved_at" IS NOT NULL)
  ),
	CONSTRAINT "general_support_ticket_time_ck" CHECK (
    isfinite("general_support_ticket"."created_at") AND isfinite("general_support_ticket"."updated_at")
    AND ("general_support_ticket"."resolved_at" IS NULL OR isfinite("general_support_ticket"."resolved_at"))
  )
);
--> statement-breakpoint
CREATE TABLE "general_support_message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"message_number" bigint NOT NULL,
	"author_user_id" text,
	"author_guest_id" uuid,
	"author_role" text NOT NULL,
	"request_id" uuid NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "general_support_message_ticket_pair_uq" UNIQUE("ticket_id","id"),
	CONSTRAINT "general_support_message_author_ck" CHECK (
    ("general_support_message"."author_user_id" IS NOT NULL AND "general_support_message"."author_guest_id" IS NULL
      AND "general_support_message"."author_role" IN ('admin','staff','requester'))
    OR ("general_support_message"."author_user_id" IS NULL AND "general_support_message"."author_guest_id" IS NOT NULL AND "general_support_message"."author_role" = 'guest')
  ),
	CONSTRAINT "general_support_message_number_ck" CHECK ("general_support_message"."message_number" > 0),
	CONSTRAINT "general_support_message_body_ck" CHECK (
    "general_support_message"."body" ~ '[^[:space:]]' AND octet_length("general_support_message"."body") <= 32768
  ),
	CONSTRAINT "general_support_message_time_ck" CHECK (isfinite("general_support_message"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "general_support_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid,
	"actor_kind" text NOT NULL,
	"actor_user_id" text,
	"actor_session_id" text,
	"actor_guest_id" uuid,
	"actor_proof_id" uuid,
	"request_id" uuid NOT NULL,
	"action" text NOT NULL,
	"previous_revision" integer,
	"revision" integer NOT NULL,
	"target_staff_user_id" text,
	"target_staff_revision" integer,
	"target_membership_revision" integer,
	"message_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "general_support_event_actor_kind_ck" CHECK ("general_support_event"."actor_kind" IN ('user', 'guest')),
	CONSTRAINT "general_support_event_actor_ck" CHECK (
    ("general_support_event"."actor_kind" = 'user' AND "general_support_event"."actor_user_id" IS NOT NULL
      AND "general_support_event"."actor_session_id" IS NOT NULL AND "general_support_event"."actor_session_id" ~ '[^[:space:]]'
      AND "general_support_event"."actor_guest_id" IS NULL AND "general_support_event"."actor_proof_id" IS NULL)
    OR ("general_support_event"."actor_kind" = 'guest' AND "general_support_event"."actor_user_id" IS NULL
      AND "general_support_event"."actor_session_id" IS NULL AND "general_support_event"."actor_guest_id" IS NOT NULL
      AND "general_support_event"."actor_proof_id" IS NOT NULL
      AND "general_support_event"."action" IN ('ticket.created', 'message.created', 'ticket.reopened'))
  ),
	CONSTRAINT "general_support_event_action_ck" CHECK ("general_support_event"."action" IN (
    'ticket.created', 'message.created', 'ticket.assigned',
    'ticket.resolved', 'ticket.reopened', 'staff.approved', 'staff.revoked'
  )),
	CONSTRAINT "general_support_event_revision_ck" CHECK (
    ("general_support_event"."action" = 'ticket.created' AND "general_support_event"."previous_revision" IS NULL AND "general_support_event"."revision" = 1)
    OR ("general_support_event"."action" IN ('message.created', 'ticket.assigned', 'ticket.resolved', 'ticket.reopened')
      AND "general_support_event"."previous_revision" IS NOT NULL
      AND "general_support_event"."previous_revision" > 0 AND "general_support_event"."revision" > 0
      AND "general_support_event"."revision"::bigint = "general_support_event"."previous_revision"::bigint + 1)
    OR ("general_support_event"."action" IN ('staff.approved', 'staff.revoked')
      AND "general_support_event"."previous_revision" IS NOT NULL AND "general_support_event"."previous_revision" >= 0
      AND ("general_support_event"."action" = 'staff.approved' OR "general_support_event"."previous_revision" > 0)
      AND "general_support_event"."revision" > 0
      AND "general_support_event"."revision"::bigint = "general_support_event"."previous_revision"::bigint + 1)
  ),
	CONSTRAINT "general_support_event_target_ck" CHECK (
    ("general_support_event"."target_staff_user_id" IS NULL AND "general_support_event"."target_staff_revision" IS NULL
      AND "general_support_event"."target_membership_revision" IS NULL)
    OR ("general_support_event"."target_staff_user_id" IS NOT NULL AND "general_support_event"."target_staff_revision" IS NOT NULL
      AND "general_support_event"."target_membership_revision" IS NOT NULL
      AND "general_support_event"."target_staff_revision" > 0 AND "general_support_event"."target_membership_revision" > 0)
  ),
	CONSTRAINT "general_support_event_shape_ck" CHECK (
    ("general_support_event"."action" IN ('ticket.created', 'message.created') AND "general_support_event"."ticket_id" IS NOT NULL
      AND "general_support_event"."message_id" IS NOT NULL AND "general_support_event"."target_staff_user_id" IS NULL
      AND "general_support_event"."target_staff_revision" IS NULL AND "general_support_event"."target_membership_revision" IS NULL)
    OR ("general_support_event"."action" = 'ticket.assigned' AND "general_support_event"."ticket_id" IS NOT NULL AND "general_support_event"."message_id" IS NULL
      AND "general_support_event"."target_staff_user_id" IS NOT NULL AND "general_support_event"."target_staff_revision" IS NOT NULL
      AND "general_support_event"."target_membership_revision" IS NOT NULL)
    OR ("general_support_event"."action" IN ('ticket.resolved', 'ticket.reopened') AND "general_support_event"."ticket_id" IS NOT NULL
      AND "general_support_event"."message_id" IS NULL AND "general_support_event"."target_staff_user_id" IS NULL
      AND "general_support_event"."target_staff_revision" IS NULL AND "general_support_event"."target_membership_revision" IS NULL)
    OR ("general_support_event"."action" IN ('staff.approved', 'staff.revoked') AND "general_support_event"."ticket_id" IS NULL
      AND "general_support_event"."actor_kind" = 'user' AND "general_support_event"."message_id" IS NULL
      AND "general_support_event"."target_staff_user_id" IS NOT NULL AND "general_support_event"."target_staff_revision" IS NOT NULL
      AND "general_support_event"."target_membership_revision" IS NOT NULL AND "general_support_event"."target_staff_revision" = "general_support_event"."revision")
  ),
	CONSTRAINT "general_support_event_time_ck" CHECK (isfinite("general_support_event"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "general_support_staff_access" ADD CONSTRAINT "general_support_staff_access_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_ticket" ADD CONSTRAINT "general_support_ticket_requester_user_id_user_id_fk" FOREIGN KEY ("requester_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_ticket" ADD CONSTRAINT "general_support_ticket_resolved_by_user_id_user_id_fk" FOREIGN KEY ("resolved_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_ticket" ADD CONSTRAINT "general_support_ticket_assignee_fk" FOREIGN KEY ("assignee_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_message" ADD CONSTRAINT "general_support_message_ticket_id_general_support_ticket_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."general_support_ticket"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_message" ADD CONSTRAINT "general_support_message_author_user_id_user_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_message" ADD CONSTRAINT "general_support_message_guest_fk" FOREIGN KEY ("ticket_id","author_guest_id") REFERENCES "public"."general_support_ticket"("id","requester_guest_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_event" ADD CONSTRAINT "general_support_event_ticket_id_general_support_ticket_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."general_support_ticket"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_event" ADD CONSTRAINT "general_support_event_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_event" ADD CONSTRAINT "general_support_event_target_fk" FOREIGN KEY ("target_staff_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_event" ADD CONSTRAINT "general_support_event_guest_fk" FOREIGN KEY ("ticket_id","actor_guest_id") REFERENCES "public"."general_support_ticket"("id","requester_guest_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_event" ADD CONSTRAINT "general_support_event_message_fk" FOREIGN KEY ("ticket_id","message_id") REFERENCES "public"."general_support_message"("ticket_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_ticket_user_request_uq" ON "general_support_ticket" USING btree ("requester_user_id","creation_request_id") WHERE "general_support_ticket"."requester_user_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_ticket_guest_uq" ON "general_support_ticket" USING btree ("requester_guest_id") WHERE "general_support_ticket"."requester_guest_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "general_support_ticket_requester_ix" ON "general_support_ticket" USING btree ("requester_user_id","created_at","id") WHERE "general_support_ticket"."requester_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "general_support_ticket_queue_ix" ON "general_support_ticket" USING btree ("status","updated_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_message_number_uq" ON "general_support_message" USING btree ("ticket_id","message_number");--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_message_user_request_uq" ON "general_support_message" USING btree ("ticket_id","author_user_id","request_id") WHERE "general_support_message"."author_user_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_message_guest_request_uq" ON "general_support_message" USING btree ("ticket_id","author_guest_id","request_id") WHERE "general_support_message"."author_guest_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_event_user_request_uq" ON "general_support_event" USING btree ("ticket_id","actor_user_id","request_id") WHERE "general_support_event"."actor_kind" = 'user';--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_event_guest_request_uq" ON "general_support_event" USING btree ("ticket_id","actor_guest_id","request_id") WHERE "general_support_event"."actor_kind" = 'guest';--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_event_access_request_uq" ON "general_support_event" USING btree ("actor_user_id","request_id") WHERE "general_support_event"."ticket_id" IS NULL AND "general_support_event"."actor_kind" = 'user';--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_event_access_revision_uq" ON "general_support_event" USING btree ("target_staff_user_id","revision") WHERE "general_support_event"."action" IN ('staff.approved', 'staff.revoked');--> statement-breakpoint
CREATE INDEX "general_support_event_ticket_time_ix" ON "general_support_event" USING btree ("ticket_id","created_at","id");

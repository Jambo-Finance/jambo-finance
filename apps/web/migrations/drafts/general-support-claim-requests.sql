CREATE TABLE "general_support_claim_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"requester_user_id" text NOT NULL,
	"staff_revision" integer NOT NULL,
	"membership_revision" integer NOT NULL,
	"requested_ticket_revision" integer NOT NULL,
	"request_id" uuid NOT NULL,
	"request_session_id" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"decided_by_user_id" text,
	"decision_session_id" text,
	"decision_request_id" uuid,
	"decision_ticket_revision" integer,
	"decided_at" timestamp with time zone,
	CONSTRAINT "general_support_claim_request_revision_ck" CHECK (
    "general_support_claim_request"."staff_revision" > 0 AND "general_support_claim_request"."membership_revision" > 0 AND "general_support_claim_request"."requested_ticket_revision" > 0
    AND ("general_support_claim_request"."decision_ticket_revision" IS NULL OR "general_support_claim_request"."decision_ticket_revision" > 0)),
	CONSTRAINT "general_support_claim_request_state_ck" CHECK (
    ("general_support_claim_request"."state" = 'pending' AND "general_support_claim_request"."decided_at" IS NULL
      OR "general_support_claim_request"."state" IN ('approved','declined','superseded') AND "general_support_claim_request"."decided_at" IS NOT NULL)
    AND (
      "general_support_claim_request"."state" IN ('approved','declined') AND "general_support_claim_request"."decided_by_user_id" IS NOT NULL
        AND "general_support_claim_request"."decision_session_id" IS NOT NULL AND "general_support_claim_request"."decision_request_id" IS NOT NULL
        AND "general_support_claim_request"."decision_ticket_revision" IS NOT NULL
      OR "general_support_claim_request"."state" IN ('pending','superseded') AND "general_support_claim_request"."decided_by_user_id" IS NULL
        AND "general_support_claim_request"."decision_session_id" IS NULL AND "general_support_claim_request"."decision_request_id" IS NULL
        AND "general_support_claim_request"."decision_ticket_revision" IS NULL
    ))
);
--> statement-breakpoint
ALTER TABLE "general_support_claim_request" ADD CONSTRAINT "general_support_claim_request_ticket_id_general_support_ticket_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."general_support_ticket"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_claim_request" ADD CONSTRAINT "general_support_claim_request_requester_user_id_user_id_fk" FOREIGN KEY ("requester_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_support_claim_request" ADD CONSTRAINT "general_support_claim_request_decided_by_user_id_user_id_fk" FOREIGN KEY ("decided_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_claim_request_retry_uq" ON "general_support_claim_request" USING btree ("ticket_id","requester_user_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_claim_request_pending_uq" ON "general_support_claim_request" USING btree ("ticket_id","requester_user_id") WHERE "general_support_claim_request"."state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "general_support_claim_request_decision_uq" ON "general_support_claim_request" USING btree ("ticket_id","decided_by_user_id","decision_request_id") WHERE "general_support_claim_request"."decision_request_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "general_support_claim_request_ticket_ix" ON "general_support_claim_request" USING btree ("ticket_id","state","id");

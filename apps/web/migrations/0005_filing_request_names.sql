-- Preserve committed history and existing records while naming the workflow filing request.
-- Apply with the reviewed migration credential inside the migrator transaction.
ALTER TABLE "filing_case" RENAME TO "filing_request";
--> statement-breakpoint
ALTER TABLE "case_client_access" RENAME TO "filing_request_client_access";
--> statement-breakpoint
ALTER TABLE "case_support_grant" RENAME TO "filing_request_support_grant";
--> statement-breakpoint
ALTER TABLE "case_message" RENAME TO "filing_request_message";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME COLUMN "case_id" TO "filing_request_id";
--> statement-breakpoint
ALTER TABLE "filing_request_support_grant" RENAME COLUMN "case_id" TO "filing_request_id";
--> statement-breakpoint
ALTER TABLE "filing_request_message" RENAME COLUMN "case_id" TO "filing_request_id";
--> statement-breakpoint
ALTER TABLE "audit_event" RENAME COLUMN "case_id" TO "filing_request_id";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME CONSTRAINT "case_client_access_case_id_filing_case_id_fk" TO "filing_request_client_access_request_fk";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME CONSTRAINT "case_client_access_user_id_user_id_fk" TO "filing_request_client_access_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME CONSTRAINT "case_client_access_granted_by_user_id_user_id_fk" TO "filing_request_client_access_granted_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME CONSTRAINT "case_client_access_revoked_by_user_id_user_id_fk" TO "filing_request_client_access_revoked_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME CONSTRAINT "case_client_pk" TO "filing_request_client_pk";
--> statement-breakpoint
ALTER INDEX "public"."case_client_inbox_ix" RENAME TO "filing_request_client_inbox_ix";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME CONSTRAINT "case_client_revision_ck" TO "filing_request_client_revision_ck";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME CONSTRAINT "case_client_revocation_ck" TO "filing_request_client_revocation_ck";
--> statement-breakpoint
ALTER TABLE "filing_request_support_grant" RENAME CONSTRAINT "case_support_grant_pkey" TO "filing_request_support_grant_pkey";
--> statement-breakpoint
ALTER TABLE "filing_request_support_grant" RENAME CONSTRAINT "case_support_grant_case_id_filing_case_id_fk" TO "filing_request_support_grant_request_fk";
--> statement-breakpoint
ALTER TABLE "filing_request_support_grant" RENAME CONSTRAINT "case_support_grant_staff_user_id_staff_access_user_id_fk" TO "filing_request_support_grant_staff_fk";
--> statement-breakpoint
ALTER TABLE "filing_request_support_grant" RENAME CONSTRAINT "case_support_grant_granted_by_user_id_user_id_fk" TO "filing_request_support_grant_granted_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "filing_request_support_grant" RENAME CONSTRAINT "case_support_grant_revoked_by_user_id_user_id_fk" TO "filing_request_support_grant_revoked_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "filing_request" RENAME CONSTRAINT "filing_case_pkey" TO "filing_request_pkey";
--> statement-breakpoint
ALTER TABLE "filing_request" RENAME CONSTRAINT "filing_case_created_by_user_id_user_id_fk" TO "filing_request_created_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER INDEX "public"."case_creation_request_uq" RENAME TO "filing_request_creation_request_uq";
--> statement-breakpoint
ALTER INDEX "public"."case_creator_year_ix" RENAME TO "filing_request_creator_year_ix";
--> statement-breakpoint
ALTER INDEX "public"."case_queue_ix" RENAME TO "filing_request_queue_ix";
--> statement-breakpoint
ALTER TABLE "filing_request" RENAME CONSTRAINT "case_tax_year_ck" TO "filing_request_tax_year_ck";
--> statement-breakpoint
ALTER TABLE "filing_request" RENAME CONSTRAINT "case_service_ck" TO "filing_request_service_ck";
--> statement-breakpoint
ALTER TABLE "filing_request" RENAME CONSTRAINT "case_state_ck" TO "filing_request_state_ck";
--> statement-breakpoint
ALTER TABLE "filing_request" RENAME CONSTRAINT "case_revision_ck" TO "filing_request_revision_ck";
--> statement-breakpoint
ALTER TABLE "filing_request" RENAME CONSTRAINT "case_message_number_ck" TO "filing_request_message_number_ck";
--> statement-breakpoint
ALTER TABLE "filing_request_message" RENAME CONSTRAINT "case_message_pkey" TO "filing_request_message_pkey";
--> statement-breakpoint
ALTER TABLE "filing_request_message" RENAME CONSTRAINT "case_message_case_id_filing_case_id_fk" TO "filing_request_message_filing_request_id_filing_request_id_fk";
--> statement-breakpoint
ALTER TABLE "filing_request_message" RENAME CONSTRAINT "case_message_author_user_id_user_id_fk" TO "filing_request_message_author_user_id_user_id_fk";
--> statement-breakpoint
ALTER INDEX "public"."message_case_number_uq" RENAME TO "message_filing_request_number_uq";
--> statement-breakpoint
ALTER TABLE "audit_event" RENAME CONSTRAINT "audit_event_case_id_filing_case_id_fk" TO "audit_event_filing_request_id_filing_request_id_fk";
--> statement-breakpoint
ALTER INDEX "public"."audit_case_time_ix" RENAME TO "audit_filing_request_time_ix";
--> statement-breakpoint
ALTER TABLE "audit_event" DROP CONSTRAINT "audit_action_ck";
--> statement-breakpoint
UPDATE "audit_event" SET "action" = 'filing_request.created' WHERE "action" = 'case.created';
--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_action_ck" CHECK ("audit_event"."action" IN (
    'staff.bootstrap', 'staff.approved', 'staff.suspended',
    'staff.reactivated', 'staff.permissions_changed', 'filing_request.created',
    'client.granted', 'client.revoked', 'support.granted',
    'support.revoked', 'message.created'
  ));

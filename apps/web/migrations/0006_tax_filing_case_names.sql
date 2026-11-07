-- Preserve prior migration history, stored records and object privileges.
-- Apply with the reviewed migration credential inside the migrator transaction.
ALTER TABLE "filing_request" RENAME TO "tax_filing_case";
--> statement-breakpoint
ALTER TABLE "filing_request_client_access" RENAME TO "tax_filing_case_client_access";
--> statement-breakpoint
ALTER TABLE "filing_request_support_grant" RENAME TO "tax_filing_case_support_grant";
--> statement-breakpoint
ALTER TABLE "filing_request_message" RENAME TO "tax_filing_case_message";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_client_access" RENAME COLUMN "filing_request_id" TO "tax_filing_case_id";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_support_grant" RENAME COLUMN "filing_request_id" TO "tax_filing_case_id";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_message" RENAME COLUMN "filing_request_id" TO "tax_filing_case_id";
--> statement-breakpoint
ALTER TABLE "audit_event" RENAME COLUMN "filing_request_id" TO "tax_filing_case_id";
--> statement-breakpoint
ALTER TABLE "tax_filing_case" RENAME CONSTRAINT "filing_request_pkey" TO "tax_filing_case_pkey";
--> statement-breakpoint
ALTER TABLE "tax_filing_case" RENAME CONSTRAINT "filing_request_created_by_user_id_user_id_fk" TO "tax_filing_case_created_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case" RENAME CONSTRAINT "filing_request_tax_year_ck" TO "tax_filing_case_tax_year_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_case" RENAME CONSTRAINT "filing_request_service_ck" TO "tax_filing_case_service_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_case" RENAME CONSTRAINT "filing_request_state_ck" TO "tax_filing_case_state_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_case" RENAME CONSTRAINT "filing_request_revision_ck" TO "tax_filing_case_revision_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_case" RENAME CONSTRAINT "filing_request_message_number_ck" TO "tax_filing_case_message_number_ck";
--> statement-breakpoint
ALTER INDEX "public"."filing_request_creation_request_uq" RENAME TO "tax_filing_case_creation_request_uq";
--> statement-breakpoint
ALTER INDEX "public"."filing_request_creator_year_ix" RENAME TO "tax_filing_case_creator_year_ix";
--> statement-breakpoint
ALTER INDEX "public"."filing_request_queue_ix" RENAME TO "tax_filing_case_queue_ix";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_client_access" RENAME CONSTRAINT "filing_request_client_access_user_id_user_id_fk" TO "tax_filing_case_client_access_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_client_access" RENAME CONSTRAINT "filing_request_client_access_granted_by_user_id_user_id_fk" TO "tax_filing_case_client_access_granted_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_client_access" RENAME CONSTRAINT "filing_request_client_access_revoked_by_user_id_user_id_fk" TO "tax_filing_case_client_access_revoked_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_client_access" RENAME CONSTRAINT "filing_request_client_access_request_fk" TO "tax_filing_case_client_access_case_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_client_access" RENAME CONSTRAINT "filing_request_client_pk" TO "tax_filing_case_client_pk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_client_access" RENAME CONSTRAINT "filing_request_client_revision_ck" TO "tax_filing_case_client_revision_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_client_access" RENAME CONSTRAINT "filing_request_client_revocation_ck" TO "tax_filing_case_client_revocation_ck";
--> statement-breakpoint
ALTER INDEX "public"."filing_request_client_inbox_ix" RENAME TO "tax_filing_case_client_inbox_ix";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_support_grant" RENAME CONSTRAINT "filing_request_support_grant_pkey" TO "tax_filing_case_support_grant_pkey";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_support_grant" RENAME CONSTRAINT "filing_request_support_grant_granted_by_user_id_user_id_fk" TO "tax_filing_case_support_grant_granted_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_support_grant" RENAME CONSTRAINT "filing_request_support_grant_revoked_by_user_id_user_id_fk" TO "tax_filing_case_support_grant_revoked_by_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_support_grant" RENAME CONSTRAINT "filing_request_support_grant_request_fk" TO "tax_filing_case_support_grant_case_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_support_grant" RENAME CONSTRAINT "filing_request_support_grant_staff_fk" TO "tax_filing_case_support_grant_staff_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_message" RENAME CONSTRAINT "filing_request_message_pkey" TO "tax_filing_case_message_pkey";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_message" RENAME CONSTRAINT "filing_request_message_filing_request_id_filing_request_id_fk" TO "tax_filing_case_message_case_fk";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_message" RENAME CONSTRAINT "filing_request_message_author_user_id_user_id_fk" TO "tax_filing_case_message_author_user_id_user_id_fk";
--> statement-breakpoint
ALTER INDEX "public"."message_filing_request_number_uq" RENAME TO "message_tax_filing_case_number_uq";
--> statement-breakpoint
ALTER TABLE "audit_event" RENAME CONSTRAINT "audit_event_filing_request_id_filing_request_id_fk" TO "audit_event_tax_filing_case_id_tax_filing_case_id_fk";
--> statement-breakpoint
ALTER INDEX "public"."audit_filing_request_time_ix" RENAME TO "audit_tax_filing_case_time_ix";
--> statement-breakpoint
ALTER TABLE "audit_event" DROP CONSTRAINT "audit_action_ck";
--> statement-breakpoint
UPDATE "audit_event" SET "action" = 'tax_filing_case.created' WHERE "action" = 'filing_request.created';
--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_action_ck" CHECK ("audit_event"."action" IN (
    'staff.bootstrap', 'staff.approved', 'staff.suspended',
    'staff.reactivated', 'staff.permissions_changed', 'tax_filing_case.created',
    'client.granted', 'client.revoked', 'support.granted',
    'support.revoked', 'message.created'
  ));

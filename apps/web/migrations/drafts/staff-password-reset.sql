-- Additive draft for Admin-initiated Staff password-reset request auditing.
-- Apply only through a separately reviewed migration after rebasing the current tip.
-- Existing migrations, rows, grants and native credential/token tables are unchanged.
ALTER TABLE "staff_workspace_event" DROP CONSTRAINT "workspace_event_action_ck";
--> statement-breakpoint
ALTER TABLE "staff_workspace_event" ADD CONSTRAINT "workspace_event_action_ck" CHECK (
  "action" IN (
    'workspace.bootstrapped',
    'invitation.created',
    'invitation.resent',
    'invitation.cancelled',
    'invitation.accepted',
    'staff.revoked',
    'admin.removal_requested',
    'admin.removal_accepted',
    'admin.removal_rejected',
    'staff.password_reset_requested'
  )
);

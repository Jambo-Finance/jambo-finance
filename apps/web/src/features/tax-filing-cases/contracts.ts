import type { readTaxFilingCaseWorkspace, replyAsStaff } from '../../server-adapters/tax-filing-cases/conversations';
import type { listAssignableSupportStaff, readTaxFilingCaseSupportTeam } from '../../server-adapters/tax-filing-cases/team';
import type { assignSupport } from '../../server-adapters/tax-filing-cases/support';

// Type-only references keep the UI aligned with the actual JSON service shapes.
// Server adapters, Auth bindings and credentials never enter the client bundle.
export type WorkspaceSnapshot = Awaited<ReturnType<typeof readTaxFilingCaseWorkspace>>;
export type TeamPage = Awaited<ReturnType<typeof readTaxFilingCaseSupportTeam>>;
export type StaffPage = Awaited<ReturnType<typeof listAssignableSupportStaff>>;
export type ConversationMessage = Awaited<ReturnType<typeof replyAsStaff>>;
export type AssignmentReceipt = Awaited<ReturnType<typeof assignSupport>>;
export type TeamCursor = NonNullable<TeamPage['nextCursor']>;
export type StaffMember = StaffPage['staff'][number];
export type SupportMember = TeamPage['members'][number];
export type WorkspaceEnvelope = { viewerUserId: string; workspace: WorkspaceSnapshot };

export type ReplyInput = { taxFilingCaseId: string; grantId: string; clientRequestId: string; body: string };
export type AssignmentInput = { taxFilingCaseId: string; staffUserId: string; kind: 'primary' | 'escalation';
  expectedTaxFilingCaseRevision: number; reason: string; requestId: string };

// These callbacks are an integration seam, not public endpoints. The review
// harness supplies an in-memory implementation. A real transport remains gated.
export interface WorkspacePort {
  read(input: { taxFilingCaseId: string; after?: string }, signal: AbortSignal): Promise<WorkspaceEnvelope>;
  team(input: { taxFilingCaseId: string; cursor: TeamCursor }, signal: AbortSignal): Promise<TeamPage>;
  staff(input: { taxFilingCaseId: string; afterUserId?: string }, signal: AbortSignal): Promise<StaffPage>;
  reply(input: ReplyInput, signal: AbortSignal): Promise<ConversationMessage>;
  assign(input: AssignmentInput, signal: AbortSignal): Promise<AssignmentReceipt>;
}

export type Notice = 'loadFailed' | 'accessLost' | 'sessionExpired' | 'sendFailed' | 'assignmentFailed'
  | 'replyRejected' | 'assignmentRejected' | 'moreMessagesFailed'
  | 'changed' | 'sent' | 'assigned' | 'assignmentSavedRefreshFailed' | 'teamFailed' | 'staffFailed';
export type PickerState = { open: boolean; loading: boolean; submitting: boolean; uncertain: boolean;
  staff: StaffMember[]; nextAfterUserId: string | null; selectedUserId: string | null;
  kind: 'primary' | 'escalation'; reason: string; error: Notice | null };
export type WorkspaceState = { phase: 'idle' | 'loading' | 'ready' | 'concealed' | 'unavailable' | 'error';
  taxFilingCaseId: string | null; viewerUserId: string | null; workspace: WorkspaceSnapshot | null;
  draft: string; sending: boolean; replyUncertain: boolean; loadingMessages: boolean; loadingTeam: boolean;
  notice: Notice | null; picker: PickerState };

export type WorkspaceLabels = {
  workspace: string; taxYear: string; status: string; caseReference: string;
  workflowStates: Record<string, string>; unknownStatus: string;
  refresh: string; loading: string; unavailable: string; concealed: string; retry: string;
  team: string; primary: string; additional: string; founder: string; founderRole: string; staff: string; missingName: string;
  noSupport: string; moreTeam: string; conversation: string; noMessages: string; participant: string;
  you: string; moreMessages: string; reply: string; replyPlaceholder: string; send: string; sending: string;
  replyLimit: string; assignmentReasonLimit: string; invalidText: string;
  replyNotAllowed: string; retryReply: string; retryReplyHint: string;
  chooseStaff: string; pickerTitle: string; staffLabel: string; noStaff: string; moreStaff: string;
  assignmentKind: string; assignPrimary: string; assignAdditional: string; assignmentReason: string;
  primaryWarning: string; assign: string; assigning: string; retryAssignment: string; retryAssignmentHint: string;
  cancel: string; close: string; countLabel: string; notices: Record<Notice, string>;
};

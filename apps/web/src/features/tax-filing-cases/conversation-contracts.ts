import type { readStaffCaseMessages, readTaxFilingCaseConversation, replyAsStaff } from '../../server/tax-filing-cases/conversations';
import type { listAssignableSupportStaff, readTaxFilingCaseSupportTeam } from '../../server/tax-filing-cases/support-team';
import type { assignSupport } from '../../server/tax-filing-cases/support-assignments';

// Type-only references keep the UI aligned with the actual JSON service shapes.
// Server modules, Auth bindings and credentials never enter the client bundle.
export type ConversationSnapshot = Awaited<ReturnType<typeof readTaxFilingCaseConversation>>;
export type SupportTeamPage = Awaited<ReturnType<typeof readTaxFilingCaseSupportTeam>>;
export type SupportStaffPage = Awaited<ReturnType<typeof listAssignableSupportStaff>>;
export type ConversationMessage = Awaited<ReturnType<typeof replyAsStaff>>;
export type SupportAssignmentReceipt = Awaited<ReturnType<typeof assignSupport>>;
export type TeamCursor = NonNullable<SupportTeamPage['nextCursor']>;
export type StaffMember = SupportStaffPage['staff'][number];
export type SupportMember = SupportTeamPage['members'][number];
export type ConversationResponse = { viewerUserId: string; workspace: ConversationSnapshot };
export type ViewedResponse<Result> = Result & { viewerUserId: string };
export type StaffCaseMessageRead = { taxFilingCaseId: string; after: string; grantId: string;
  expectedViewerUserId: string; expectedViewerSessionId: string };

export type StaffReplyInput = { taxFilingCaseId: string; grantId: string; clientRequestId: string; body: string };
// The retained wire/storage value 'escalation' means additional support.
export type SupportAssignmentInput = { taxFilingCaseId: string; staffUserId: string; kind: 'primary' | 'escalation';
  expectedTaxFilingCaseRevision: number; reason: string; requestId: string };
export type SupportRevocationInput = { taxFilingCaseId: string; grantId: string;
  expectedTaxFilingCaseRevision: number; reason: string; requestId: string };

// Browser operations share the real server-service DTOs. A client module
// creates their transport; every request is authorized again on the server.
export interface ConversationOperations {
  read(input: { taxFilingCaseId: string; after?: string }, signal: AbortSignal): Promise<ConversationResponse>;
  readNewMessages?(input: StaffCaseMessageRead, signal: AbortSignal): Promise<ViewedResponse<Awaited<ReturnType<typeof readStaffCaseMessages>>>>;
  team(input: { taxFilingCaseId: string; cursor: TeamCursor }, signal: AbortSignal): Promise<ViewedResponse<SupportTeamPage>>;
  staff(input: { taxFilingCaseId: string; afterUserId?: string }, signal: AbortSignal): Promise<ViewedResponse<SupportStaffPage>>;
  reply(input: StaffReplyInput, signal: AbortSignal): Promise<ViewedResponse<ConversationMessage>>;
  assign(input: SupportAssignmentInput, signal: AbortSignal): Promise<ViewedResponse<SupportAssignmentReceipt>>;
  revoke(input: SupportRevocationInput, signal: AbortSignal): Promise<ViewedResponse<SupportAssignmentReceipt>>;
}

export type Notice = 'loadFailed' | 'accessLost' | 'sessionExpired' | 'sendFailed' | 'assignmentFailed'
  | 'revocationFailed' | 'revocationRejected' | 'revoked' | 'revocationSavedRefreshFailed'
  | 'replyRejected' | 'assignmentRejected' | 'moreMessagesFailed'
  | 'changed' | 'sent' | 'assigned' | 'assignmentSavedRefreshFailed' | 'teamFailed' | 'staffFailed';
export type SupportPickerState = { open: boolean; loading: boolean; submitting: boolean; uncertain: boolean;
  staff: StaffMember[]; nextAfterUserId: string | null; selectedUserId: string | null;
  kind: 'primary' | 'escalation'; reason: string; error: Notice | null };
export type SupportRevocationState = { target: SupportMember | null; reason: string;
  submitting: boolean; uncertain: boolean; error: Notice | null };
export type ConversationState = { phase: 'idle' | 'loading' | 'ready' | 'concealed' | 'unavailable' | 'error';
  taxFilingCaseId: string | null; viewerUserId: string | null; workspace: ConversationSnapshot | null;
  draft: string; sending: boolean; replyUncertain: boolean; loadingMessages: boolean; loadingTeam: boolean;
  notice: Notice | null; picker: SupportPickerState; revocation: SupportRevocationState };

export type ConversationLabels = {
  workspace: string; taxYear: string; status: string; caseReference: string;
  workflowStates: Record<string, string>; unknownStatus: string;
  refresh: string; loading: string; unavailable: string; concealed: string; retry: string;
  team: string; viewSupportTeam: string; assignSupportStaff: string;
  phoneActions: { backToConversations: string; team: string; assign: string };
  primary: string; additional: string; founder: string; founderRole: string; staff: string; missingName: string;
  noSupport: string; moreTeam: string; conversation: string; noMessages: string; participant: string;
  you: string; moreMessages: string; reply: string; replyPlaceholder: string; send: string; sending: string;
  replyLimit: string; assignmentReasonLimit: string; invalidText: string;
  replyNotAllowed: string; retryReply: string; retryReplyHint: string;
  chooseStaff: string; pickerTitle: string; staffLabel: string; noStaff: string; moreStaff: string;
  assignmentKind: string; assignPrimary: string; assignAdditional: string; assignmentReason: string;
  primaryWarning: string; assign: string; assigning: string; retryAssignment: string; retryAssignmentHint: string;
  removeSupport: string; revocationTitle: string; revocationReason: string; revocationWarning: string;
  confirmRevocation: string; revoking: string; retryRevocation: string; retryRevocationHint: string;
  cancel: string; close: string; countLabel: string; notices: Record<Notice, string>;
};

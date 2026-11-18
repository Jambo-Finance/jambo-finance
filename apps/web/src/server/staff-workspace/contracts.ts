import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { ConversationResponse } from '../../features/tax-filing-cases/conversation-contracts';
import type { ConversationListResponse } from '../../features/tax-filing-cases/list-contracts';

export type WorkspaceRole = 'admin' | 'staff';
export type WorkspaceMember = {
  userId: string; fullName: string | null; email: string; emailVerified: boolean;
  role: WorkspaceRole; state: 'active' | 'revoked'; revision: number;
  canHandleCaseConversations: boolean;
};
export type WorkspaceAdmission = {
  viewer: { userId: string; sessionId: string; fullName: string | null; email: string };
  membership: { role: WorkspaceRole; state: 'active'; revision: number };
  sessionPolicy: SessionPolicyStatus;
  capabilities: {
    caseConversations: boolean; manageCaseConversations: boolean;
    generalSupport: boolean; manageGeneralSupport: boolean;
  };
};
export type WorkspaceMembersPage = {
  viewer: Pick<WorkspaceAdmission['viewer'], 'userId' | 'sessionId'>;
  members: WorkspaceMember[];
  nextAfter: string | null;
};
export type WorkspaceCaseEntryTarget = { taxFilingCaseId?: string };
export type WorkspaceEntryTarget = WorkspaceCaseEntryTarget | { members: true } | { overview: true };
export type WorkspaceEntryCase =
  | { kind: 'conversation'; data: ConversationResponse }
  | { kind: 'inbox'; data: ConversationListResponse }
  | { kind: 'conversation' | 'inbox'; status: 403 | 409 };
export type WorkspaceEntry = {
  sessionPolicy: SessionPolicyStatus;
  admission: WorkspaceAdmission | null;
  case?: WorkspaceEntryCase;
  membersPage?: WorkspaceMembersPage;
  overviewSummary?: WorkspaceSummary;
};
export type WorkspaceSummary = {
  viewer: Pick<WorkspaceAdmission['viewer'], 'userId' | 'sessionId'>;
  activeMembers: number | null;
  pendingInvitations: number | null;
  conversationsShown: number | null;
};
export type WorkspaceCaseStaffNotice = {
  id: string;
  taxFilingCaseId: string;
  kind: 'assigned' | 'client-reply';
  createdAt: string;
};
export type WorkspaceCaseStaffNoticePage = {
  viewerUserId: string;
  viewerSessionId: string;
  notices: WorkspaceCaseStaffNotice[];
  nextAfterId: string | null;
};
export type WorkspaceOverview = { activeMembers: number; pendingInvitations: number };
export type Invitation = {
  id: string; email: string; role: 'staff'; state: 'pending' | 'accepted' | 'cancelled' | 'expired';
  canHandleCaseConversations: boolean; invitedByUserId: string; acceptedByUserId: string | null;
  revision: number; expiresAt: string; createdAt: string;
};
export type InvitationStatus = {
  state: 'different-account' | 'setup-required' | 'sign-in-required' | 'eligible' | 'accepted' | 'unavailable';
  viewer: Pick<WorkspaceAdmission['viewer'], 'userId' | 'sessionId'>;
};
/** Private server delivery material. Never serialize this object into an HTTP response/log. */
export type InvitationIssue = {
  invitation: Invitation; replayed: boolean;
  delivery: { token: string; email: string; invitationId: string; expiresAt: string } | null;
};
export type AdminRemoval = {
  id: string; requestedByUserId: string; targetUserId: string; targetMembershipRevision: number;
  reason: string; state: 'pending' | 'accepted' | 'rejected'; revision: number;
  createdAt: string; respondedAt: string | null;
  requestedBy: { userId: string; fullName: string | null; email: string };
  target: { userId: string; fullName: string | null; email: string };
};
export type PageInput = { after?: string; limit?: number };
export type InviteInput = { email: string; canHandleCaseConversations?: boolean; requestId: string };
export type InvitationChange = { invitationId: string; expectedRevision: number; requestId: string };
export type RevokeStaffInput = { targetUserId: string; expectedRevision: number; reason: string; requestId: string };
export type RemovalResponse = { removalRequestId: string; expectedRevision: number; consent: boolean; requestId: string };
export type WorkspaceErrorCode = 'INVALID_REQUEST' | 'WORKSPACE_REQUIRED' | 'WORKSPACE_ADMIN_REQUIRED'
  | 'WORKSPACE_CHANGED' | 'WORKSPACE_UNAVAILABLE' | 'INVITATION_INVALID' | 'INVITATION_EXPIRED'
  | 'INVITATION_RECIPIENT_MISMATCH' | 'INVITATION_ALREADY_PENDING' | 'MEMBERSHIP_ALREADY_ACTIVE'
  | 'ADMIN_SELF_REMOVAL' | 'LAST_ADMIN' | 'REQUEST_KEY_REUSED';

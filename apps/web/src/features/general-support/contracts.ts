import type { GeneralSupportCategory } from '../../lib/general-support-topics';

export type Viewer = { viewerUserId: string; viewerSessionId: string };
export type StaffIdentity = { userId: string; fullName: string | null; role: 'admin' | 'staff';
  staffRevision: number; membershipRevision: number };
export type Ticket = {
  category?: GeneralSupportCategory | null;
  issue?: 'lostAuthenticator';
  id: string; subject: string; status: 'open' | 'resolved'; revision: number;
  requester: { userId: string | null; fullName: string | null; role: 'requester' | 'guest' };
  assignee: StaffIdentity | null; createdAt: string; updatedAt: string; resolvedAt: string | null;
};
export type Message = { id: string; number: string; body: string;
  author: { userId: string | null; fullName: string | null; role: 'admin' | 'staff' | 'requester' | 'guest' };
  createdAt: string };
export const staffQueues = ['all', 'active', 'available', 'myWork', 'myRequests', 'needsApproval'] as const;
export type StaffQueue = (typeof staffQueues)[number];
export function staffQueue(value: unknown): StaffQueue {
  return staffQueues.find(queue => queue === value) ?? 'all';
}
export const staffNoticeKinds = ['claim-requested', 'claim-approved', 'claim-declined', 'claim-superseded', 'assigned', 'requester-reply'] as const;
export type StaffNotice = { id: string; ticketId: string; claimId: string | null;
  kind: (typeof staffNoticeKinds)[number]; createdAt: string };
export type StaffNoticePage = Viewer & { notices: StaffNotice[]; nextAfterId: string | null };
export type ClaimState = 'pending' | 'approved' | 'declined' | 'superseded';
export type Claim = { claimId: string; ticketId: string; requestedAt: string; state: ClaimState }
  & ({ requester: { userId: string; fullName: string | null }; eligibleToApprove: boolean }
    | { requester?: never; eligibleToApprove?: never });
export type ClaimPage = Viewer & { claims: Claim[]; nextAfterId: string | null };
export type ClaimRequestReceipt = Viewer & { claimId: string; ticketId: string; initialState: 'pending' };
export type ClaimDecisionReceipt = Viewer & { claimId: string; ticketId: string; state: 'approved' | 'declined' };
export type ActorAccess = { role: 'admin' | 'staff'; revision: number; membershipRevision: number };
export type TicketList = Viewer & { tickets: Ticket[]; nextAfterId: string | null; staff?: ActorAccess };
export type TicketView = Viewer & { ticket: Ticket; messages: Message[]; nextAfter: string | null;
  permissions: { requester: boolean; staffRevision: number | null; membershipRevision: number | null; assign: boolean; resolve: boolean } };
export type StaffPage = Viewer & { staff: StaffIdentity[]; nextAfterUserId: string | null };
export type AccessMember = { userId: string; fullName: string | null; role: 'staff';
  membershipRevision: number; accessRevision: number; approved: boolean };
export type AccessPage = Viewer & { staff: ActorAccess; members: AccessMember[]; nextAfterUserId: string | null };
export type Receipt = Viewer & { ticketId: string; eventId: string; revision: number;
  action: string; occurredAt: string; message?: Message };
export type AccessReceipt = Viewer & { targetUserId: string; approved: boolean; revision: number;
  membershipRevision: number; eventId: string; action: string; occurredAt: string };
export type Operation = 'create' | 'listOwn' | 'listStaff' | 'read' | 'readStaff'
  | 'replyRequester' | 'replyStaff' | 'listStaffNotices' | 'listClaims' | 'requestClaim' | 'claimForSelf' | 'decideClaim' | 'assign' | 'resolve' | 'reopen' | 'staff' | 'listAccess' | 'setAccess';
export type SupportClient = {
  request<Result extends Viewer>(operation: Operation, input: object, signal?: AbortSignal): Promise<Result>;
};
export type Binding = Readonly<{ userId: string; sessionId: string; generation: string;
  mode: 'staff' | 'requester'; manageAccess: boolean }>;

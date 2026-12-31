import type { GeneralSupportCategory } from '../../lib/general-support-topics';

/** Public ticket-only context. These correlation fields are not a credential;
 * the separate HttpOnly host cookie is required on every protected request. */
export type GuestBinding = Readonly<{
  viewerId: string; ticketId: string; revision: number; expiresAt: string;
}>;
export type GuestChallenge = { id: string; expiresAt: string; resendAt: string };
export type GuestStatus = {
  scope: 'general-support-guest'; state: 'required' | 'challenge' | 'active';
  serverNow: string; binding: GuestBinding | null; challenge: GuestChallenge | null;
  ticketCreated: boolean;
};
export type GuestMessage = { id: string; number: string; body: string;
  author: { fullName: string | null; role: 'admin' | 'staff' | 'requester' | 'guest' }; createdAt: string };
export type GuestTicket = { id: string; subject: string; status: 'open' | 'resolved'; revision: number;
  issue?: 'lostAuthenticator';
  category?: GeneralSupportCategory | null;
  requester: { fullName: null; role: 'guest' };
  assignee: { fullName: string | null; role: 'admin' | 'staff' } | null;
  createdAt: string; updatedAt: string; resolvedAt: string | null };
export type GuestView = GuestStatus & { ticket: GuestTicket; messages: GuestMessage[]; nextAfter: string | null };
export type GuestReceipt = GuestStatus & { ticketId: string; eventId: string; revision: number;
  action: string; occurredAt: string; message?: GuestMessage };

export type GuestInput = {
  status: { ticketId?: string; challengeRequestId?: string; includeThread?: never }
    | { ticketId: string; includeThread: true; challengeRequestId?: never };
  challenge: { email: string; ticketId?: string; requestId: string; locale: 'en' | 'sw' };
  verify: { challengeId: string; code: string; requestId: string };
  create: { subject?: string; body?: string; requestId: string; expectedBinding: GuestBinding;
    issue?: 'lostAuthenticator'; category?: GeneralSupportCategory };
  read: { ticketId: string; after?: string; limit?: number };
  reply: { ticketId: string; body: string; requestId: string; expectedBinding: GuestBinding };
  reopen: { ticketId: string; expectedRevision: number; requestId: string; expectedBinding: GuestBinding };
  close: { requestId: string; expectedBinding: GuestBinding | null };
};
export type GuestOperation = keyof GuestInput;
export type GuestResults = { status: GuestStatus | GuestView; challenge: GuestStatus; verify: GuestStatus;
  create: GuestReceipt; read: GuestView; reply: GuestReceipt; reopen: GuestReceipt; close: GuestStatus };
export type GuestClient = {
  request<Operation extends GuestOperation>(operation: Operation, input: GuestInput[Operation], signal?: AbortSignal): Promise<GuestResults[Operation]>;
};
export type GuestErrorCode = 'GENERAL_GUEST_INVALID_INPUT' | 'GENERAL_GUEST_BROWSER_REQUIRED'
  | 'GENERAL_GUEST_ACCESS_REQUIRED' | 'GENERAL_GUEST_CONTEXT_CHANGED' | 'GENERAL_GUEST_CHALLENGE_CHANGED'
  | 'GENERAL_GUEST_CODE_INVALID' | 'GENERAL_GUEST_CODE_EXPIRED' | 'GENERAL_GUEST_CODE_EXHAUSTED'
  | 'GENERAL_GUEST_RATE_LIMITED' | 'GENERAL_GUEST_CODE_NOT_QUEUED' | 'GENERAL_GUEST_UNAVAILABLE';

import type { getDatabase } from '../database';
import type { generalSupportStaffAccess, generalSupportTicket } from '../../database/general-support';
import type { CurrentSessionBinding } from '../authentication/current-session';
import type { workspaceMembership } from '../../database/staff-workspace';

type Database = ReturnType<typeof getDatabase>;
export type SupportTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
export type StaffAccess = typeof generalSupportStaffAccess.$inferSelect;
export type Ticket = typeof generalSupportTicket.$inferSelect;
export type Membership = typeof workspaceMembership.$inferSelect;
export type StaffAuthority = Readonly<{ role: 'admin' | 'staff'; revision: number; membershipRevision: number }>;

export type GuestTicketBinding = Readonly<{ ticketId: string; guestId: string; proofId: string }>;

/** Server-only integration with the reviewed email-proof issuer, not a browser
 * principal. No provider is installed by G1a. The issuer must bind one ticket,
 * lock/recheck its retained proof on this connection, and enforce current expiry,
 * revocation and generation. It never establishes an Auth account session.
 * Resolve before opening the transaction; recheck after ticket waits and before
 * completion. Proof writers must follow ticket -> proof lock order. */
export interface GuestTicketProofProvider {
  resolve(headers: Headers): Promise<GuestTicketBinding>;
  recheck(transaction: SupportTransaction, binding: GuestTicketBinding): Promise<Readonly<{ email: string }>>;
  /** Optional fast path. The caller holds the exact existing ticket, and must
   * assert against a fresh database clock before work and before returning. */
  lockExistingTicket?(transaction: SupportTransaction, binding: GuestTicketBinding,
    ticket: Pick<Ticket, 'id' | 'requesterGuestId'>): Promise<Readonly<{ email: string; assertCurrent(): Promise<void> }>>;
}

export type UserActor = Readonly<{ kind: 'user'; userId: string; sessionId: string }>;
export type GuestActor = Readonly<{ kind: 'guest'; guestId: string; proofId: string }>;
export type Actor = UserActor | GuestActor;
export type OperationContext = {
  transaction: SupportTransaction;
  actor: Actor;
  email: string;
  assertAccess: () => Promise<void>;
};
export type AccountContext = OperationContext & {
  actor: UserActor;
  binding: CurrentSessionBinding;
  staff: ReadonlyMap<string, StaffAccess>;
  memberships: ReadonlyMap<string, Membership>;
  authorities: ReadonlyMap<string, StaffAuthority>;
};
export type TicketContext = OperationContext & { ticket: Ticket };
export type AccountTicketContext = AccountContext & { ticket: Ticket };

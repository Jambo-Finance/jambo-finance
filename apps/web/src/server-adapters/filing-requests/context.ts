import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { filingRequestSupportGrant, filingRequest } from '../../database/filing-requests';
import { staffAccess } from '../../database/staff';
import { recheckCurrentSession, resolveCurrentSession } from '../authentication/current-session';
import type { CurrentSessionBinding } from '../authentication/current-session';
import { getDatabase } from '../database';

type Database = ReturnType<typeof getDatabase>;
export type FilingRequestTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
export type StaffAccess = typeof staffAccess.$inferSelect;
export type ActorContext = {
  transaction: FilingRequestTransaction;
  actor: { userId: string; sessionId: string };
  assertLive: () => Promise<void>;
};
export type FilingRequestContext = ActorContext & {
  staff: ReadonlyMap<string, StaffAccess>;
  filing: Pick<typeof filingRequest.$inferSelect, 'id' | 'taxYear' | 'workflowState' | 'revision'>;
};

export function invalidInput(): never {
  throw new APIError('BAD_REQUEST', { code: 'INVALID_FILING_REQUEST_INPUT', message: 'Check the filing request and try again.' });
}

export function accessDenied(): never {
  // Do not distinguish a missing filing request from a filing request the person cannot access.
  throw new APIError('FORBIDDEN', { code: 'FILING_REQUEST_ACCESS_DENIED', message: 'This filing request is not available to you.' });
}

export function changed(code = 'FILING_REQUEST_CHANGED'): never {
  throw new APIError('CONFLICT', { code, message: 'The filing request changed. Refresh it before trying again.' });
}

export function inputObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidInput();
  if (Object.keys(value).some((key) => !keys.includes(key))) invalidInput();
  return value as Record<string, unknown>;
}

export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) invalidInput();
  return value.toLowerCase();
}

export function accountId(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 256 || value.trim() !== value) invalidInput();
  return value;
}

export function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2147483647) invalidInput();
  return value;
}

export function boundedText(value: unknown, maximumBytes: number): string {
  if (typeof value !== 'string') invalidInput();
  // Canonical text is also what retry comparisons use. Never silently truncate.
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!text || Buffer.byteLength(text, 'utf8') > maximumBytes || text.includes('\u0000')) invalidInput();
  // PostgreSQL text cannot store unpaired UTF-16 surrogates without replacement.
  if (text !== text.toWellFormed()) invalidInput();
  return text;
}

export function handlesSupport(staff: StaffAccess | undefined): staff is StaffAccess {
  return staff?.status === 'active' && staff.canHandleSupport;
}

export function requireManager(context: FilingRequestContext): void {
  const staff = context.staff.get(context.actor.userId);
  if (!handlesSupport(staff) || !staff.canManageSupport) accessDenied();
}

// Both creation and existing-filing request operations use the same user → session order.
// Resolve the library session before the caller starts its transaction.
export async function lockActor(
  transaction: FilingRequestTransaction,
  binding: CurrentSessionBinding,
  userIds: readonly string[] = [],
): Promise<ActorContext> {
  await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
  await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
  for (const id of [...new Set([binding.userId, ...userIds])].sort()) {
    const [account] = await transaction.select({ id: user.id }).from(user)
      .where(eq(user.id, id)).for('share');
    if (!account) accessDenied();
  }
  const assertLive = async () => {
    const current = await recheckCurrentSession(transaction, binding);
    if (!current.emailVerified) accessDenied();
  };
  await assertLive();
  return { transaction, actor: binding, assertLive };
}

export function filingRequestOperationFailed(error: unknown): never {
  if (isAPIError(error)) throw error;
  const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code
    ?? (error as { code?: string })?.code;
  if (code && ['40001', '40P01', '55P03'].includes(code)) changed('FILING_REQUEST_BUSY');
  throw new APIError('INTERNAL_SERVER_ERROR', {
    code: 'FILING_REQUEST_OPERATION_UNAVAILABLE', message: 'The filing request operation could not be completed. Please try again.',
  });
}

type OperationOptions = {
  write: boolean;
  targetUserId?: string;
  planAssignments?: boolean;
  retainedGrantId?: string;
};

// No request principal or credential can be supplied through operation input.
export async function withFilingRequest<T>(
  headers: Headers,
  filingRequestId: string,
  options: OperationOptions,
  operation: (context: FilingRequestContext) => Promise<T>,
): Promise<T> {
  try {
    const binding = await resolveCurrentSession(headers);
    const database = getDatabase();
    // Discover lock targets before taking locks. Revalidate this snapshot after
    // the filing request lock; never acquire an earlier-order user/staff lock late.
    const planned = options.planAssignments ? await database.select({
      id: filingRequestSupportGrant.id, staffUserId: filingRequestSupportGrant.staffUserId,
    }).from(filingRequestSupportGrant).where(and(
      eq(filingRequestSupportGrant.filingRequestId, filingRequestId),
      options.retainedGrantId
        ? or(isNull(filingRequestSupportGrant.revokedAt), eq(filingRequestSupportGrant.id, options.retainedGrantId))
        : isNull(filingRequestSupportGrant.revokedAt),
    )) : [];
    const users = [...new Set([
      binding.userId, ...(options.targetUserId ? [options.targetUserId] : []),
      ...planned.map((grant) => grant.staffUserId),
    ])].sort();

    return await database.transaction(async (transaction) => {
      const actor = await lockActor(transaction, binding, users);
      const { assertLive } = actor;
      const staff = new Map<string, StaffAccess>();
      for (const id of users) {
        const [record] = await transaction.select().from(staffAccess)
          .where(eq(staffAccess.userId, id)).for('share');
        if (record) staff.set(id, record);
      }
      if (options.planAssignments) {
        const manager = staff.get(binding.userId);
        if (!handlesSupport(manager) || !manager.canManageSupport) accessDenied();
      }
      const [filing] = await transaction.select({
        id: filingRequest.id, taxYear: filingRequest.taxYear,
        workflowState: filingRequest.workflowState, revision: filingRequest.revision,
      }).from(filingRequest).where(eq(filingRequest.id, filingRequestId))
        .for(options.write ? 'update' : 'share');
      if (!filing) accessDenied();
      await assertLive(); // Expiry may have occurred while waiting for domain locks.
      if (options.planAssignments) {
        const current = await transaction.select({
          id: filingRequestSupportGrant.id, staffUserId: filingRequestSupportGrant.staffUserId,
        }).from(filingRequestSupportGrant).where(and(
          eq(filingRequestSupportGrant.filingRequestId, filingRequestId),
          options.retainedGrantId
            ? or(isNull(filingRequestSupportGrant.revokedAt), eq(filingRequestSupportGrant.id, options.retainedGrantId))
            : isNull(filingRequestSupportGrant.revokedAt),
        ));
        const signature = (rows: typeof current) => rows.map((row) => `${row.id}:${row.staffUserId}`).sort().join('|');
        if (signature(planned) !== signature(current)) changed('FILING_REQUEST_ASSIGNMENTS_CHANGED');
      }
      const result = await operation({ ...actor, staff, filing });
      // Session SHARE prevents deletion, not elapsed time. Late expiry rolls
      // back all domain writes instead of returning a stale successful result.
      await assertLive();
      return result;
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    filingRequestOperationFailed(error);
  }
}

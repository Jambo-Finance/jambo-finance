import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { taxFilingCaseSupportGrant, taxFilingCase } from '../../database/tax-filing-cases';
import { staffAccess } from '../../database/staff-access';
import { recheckCurrentSession, resolveCurrentSession } from '../authentication/current-session';
import type { CurrentSessionBinding } from '../authentication/current-session';
import type { SessionResourceReadLockExecutor } from '../authentication/session-access';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import { getDatabase } from '../database';

type Database = ReturnType<typeof getDatabase>;
export type TaxFilingCaseTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
export type TaxFilingCaseResourceAccess = (
  transaction: TaxFilingCaseTransaction,
  binding: CurrentSessionBinding,
) => Promise<void>;
export type TaxFilingCaseStaffReadAccess = (
  transaction: TaxFilingCaseTransaction,
  binding: CurrentSessionBinding,
  // Forward only through transparent wrappers that do not wait after acquisition.
  onInitialStatus?: (status: SessionPolicyStatus) => void,
) => Promise<() => Promise<void>>;
export type TaxFilingCaseOperationPolicy = Readonly<{
  recheckResourceAccess?: TaxFilingCaseResourceAccess;
  // Only mounted Staff reads use the locked session guard. They must also
  // establish current support eligibility inside the resource transaction.
  lockStaffReadAccess?: TaxFilingCaseStaffReadAccess;
}>;
export type StaffAccess = typeof staffAccess.$inferSelect;
export type ActorContext = {
  transaction: TaxFilingCaseTransaction;
  actor: { userId: string; sessionId: string };
  assertSessionAccess: () => Promise<void>;
};
export type TaxFilingCaseContext = ActorContext & {
  staff: ReadonlyMap<string, StaffAccess>;
  taxFilingCase: Pick<typeof taxFilingCase.$inferSelect, 'id' | 'taxYear' | 'workflowState' | 'revision'>;
};

export function invalidInput(): never {
  throw new APIError('BAD_REQUEST', { code: 'TAX_FILING_CASE_INVALID_INPUT', message: 'Check the tax filing case and try again.' });
}

export function accessDenied(): never {
  // Do not distinguish a missing tax filing case from a tax filing case the person cannot access.
  throw new APIError('FORBIDDEN', { code: 'TAX_FILING_CASE_ACCESS_DENIED', message: 'This tax filing case is not available to you.' });
}

export function changed(code = 'TAX_FILING_CASE_CHANGED'): never {
  throw new APIError('CONFLICT', { code, message: 'The tax filing case changed. Refresh it before trying again.' });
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

export function requireManager(context: TaxFilingCaseContext): void {
  const staff = context.staff.get(context.actor.userId);
  if (!handlesSupport(staff) || !staff.canManageSupport) accessDenied();
}

// Both creation and existing-tax filing case operations use the same user → session order.
// Resolve the library session before the caller starts its transaction.
export async function lockActor(
  transaction: TaxFilingCaseTransaction,
  binding: CurrentSessionBinding,
  userIds: readonly string[] = [],
  policy: TaxFilingCaseOperationPolicy = {},
): Promise<ActorContext> {
  const { recheckResourceAccess, lockStaffReadAccess } = policy;
  if (lockStaffReadAccess) {
    await transaction.execute(sql`select set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
  } else {
    await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
  }
  for (const id of [...new Set([binding.userId, ...userIds])].sort()) {
    const [account] = await transaction.select({ id: user.id }).from(user)
      .where(eq(user.id, id)).for('share');
    if (!account) accessDenied();
  }
  const acquisition: { status?: SessionPolicyStatus } = {};
  const assertSessionAccess = lockStaffReadAccess ? await lockStaffReadAccess(transaction, binding, status => {
    acquisition.status = status;
  }) : async () => {
    const current = await recheckCurrentSession(transaction, binding);
    if (!current.emailVerified) accessDenied();
    // A host-selected assurance policy uses this connection and the locks we
    // already hold. Recheck at every existing post-wait/pre-write/final boundary.
    // Never call the native request session API beneath these row locks.
    await recheckResourceAccess?.(transaction, binding);
  };
  const initialStatus = acquisition.status;
  // This is the immediate acquisition checkpoint. A wrapper that waits must
  // not forward the callback; every later assertion remains a fresh check.
  if (!initialStatus || initialStatus.reason !== null
    || (initialStatus.state !== 'active' && initialStatus.state !== 'warning')) await assertSessionAccess();
  return { transaction, actor: binding, assertSessionAccess };
}

export function taxFilingCaseOperationFailed(error: unknown): never {
  if (isAPIError(error)) throw error;
  const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code
    ?? (error as { code?: string })?.code;
  if (code && ['40001', '40P01', '55P03'].includes(code)) changed('TAX_FILING_CASE_BUSY');
  throw new APIError('INTERNAL_SERVER_ERROR', {
    code: 'TAX_FILING_CASE_OPERATION_UNAVAILABLE', message: 'The tax filing case operation could not be completed. Please try again.',
  });
}

type OperationOptions = TaxFilingCaseOperationPolicy & {
  write: boolean;
  targetStaffUserId?: string;
  includeSupportGrantOwners?: boolean;
  retainedGrantId?: string;
  authorizeManagement?: (context: ActorContext & { staff: ReadonlyMap<string, StaffAccess> }) => Promise<void>;
};

/** The caller already holds its user/session locks and any earlier-order Staff locks. */
export async function lockTaxFilingCase(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string, write: boolean,
  executeReadLock?: SessionResourceReadLockExecutor) {
  if (write && executeReadLock) throw new Error('A checked read lock cannot be used for a write.');
  const query = transaction.select({
    id: taxFilingCase.id, taxYear: taxFilingCase.taxYear,
    workflowState: taxFilingCase.workflowState, revision: taxFilingCase.revision,
  }).from(taxFilingCase).where(eq(taxFilingCase.id, taxFilingCaseId)).for(write ? 'update' : 'share');
  if (executeReadLock) return executeReadLock(query, rows => {
    const row = rows[0];
    // Domain absence retains its earlier denial precedence over post-lock expiry.
    if (!row || rows.length !== 1) accessDenied();
    if (typeof row.id !== 'string' || typeof row.tax_year !== 'number'
      || typeof row.workflow_state !== 'string' || typeof row.revision !== 'number') {
      throw new Error('The locked tax filing case row could not be decoded.');
    }
    const id = taxFilingCase.id.mapFromDriverValue(row.id);
    const taxYear = taxFilingCase.taxYear.mapFromDriverValue(row.tax_year);
    const workflowState = taxFilingCase.workflowState.mapFromDriverValue(row.workflow_state);
    const revision = taxFilingCase.revision.mapFromDriverValue(row.revision);
    if (typeof id !== 'string' || typeof taxYear !== 'number' || !Number.isSafeInteger(taxYear)
      || typeof workflowState !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision)) {
      throw new Error('The locked tax filing case row could not be decoded.');
    }
    return { id, taxYear, workflowState, revision };
  });
  const [filing] = await query;
  if (!filing) accessDenied();
  return filing;
}

// No request principal or credential can be supplied through operation input.
export async function withTaxFilingCase<T>(
  headers: Headers,
  taxFilingCaseId: string,
  options: OperationOptions,
  operation: (context: TaxFilingCaseContext) => Promise<T>,
): Promise<T> {
  const policy = { recheckResourceAccess: options.recheckResourceAccess,
    lockStaffReadAccess: options.write ? undefined : options.lockStaffReadAccess };
  try {
    const binding = await resolveCurrentSession(headers);
    const database = getDatabase();
    // Discover lock targets before taking locks. Revalidate this snapshot after
    // the tax filing case lock; never acquire an earlier-order user/staff lock late.
    const initialSupportGrants = options.includeSupportGrantOwners ? await database.select({
      id: taxFilingCaseSupportGrant.id, staffUserId: taxFilingCaseSupportGrant.staffUserId,
    }).from(taxFilingCaseSupportGrant).where(and(
      eq(taxFilingCaseSupportGrant.taxFilingCaseId, taxFilingCaseId),
      options.retainedGrantId
        ? or(isNull(taxFilingCaseSupportGrant.revokedAt), eq(taxFilingCaseSupportGrant.id, options.retainedGrantId))
        : isNull(taxFilingCaseSupportGrant.revokedAt),
    )) : [];
    const userIdsToLock = [...new Set([
      binding.userId, ...(options.targetStaffUserId ? [options.targetStaffUserId] : []),
      ...initialSupportGrants.map((grant) => grant.staffUserId),
    ])].sort();

    return await database.transaction(async (transaction) => {
      const actor = await lockActor(transaction, binding, userIdsToLock, policy);
      const { assertSessionAccess } = actor;
      const staff = new Map<string, StaffAccess>();
      for (const id of userIdsToLock) {
        const [record] = await transaction.select().from(staffAccess)
          .where(eq(staffAccess.userId, id)).for('share');
        if (record) staff.set(id, record);
      }
      if (policy.lockStaffReadAccess && !handlesSupport(staff.get(binding.userId))) accessDenied();
      if (options.includeSupportGrantOwners) {
        const manager = staff.get(binding.userId);
        if (!handlesSupport(manager) || !manager.canManageSupport) accessDenied();
      }
      // Authorize management before a changed lock-target snapshot can reveal a
      // conflict. This callback uses the actor/staff locks already held.
      await options.authorizeManagement?.({ ...actor, staff });
      const filing = await lockTaxFilingCase(transaction, taxFilingCaseId, options.write);
      await assertSessionAccess(); // Expiry may have occurred while waiting for domain locks.
      if (options.includeSupportGrantOwners) {
        const currentSupportGrants = await transaction.select({
          id: taxFilingCaseSupportGrant.id, staffUserId: taxFilingCaseSupportGrant.staffUserId,
        }).from(taxFilingCaseSupportGrant).where(and(
          eq(taxFilingCaseSupportGrant.taxFilingCaseId, taxFilingCaseId),
          options.retainedGrantId
            ? or(isNull(taxFilingCaseSupportGrant.revokedAt), eq(taxFilingCaseSupportGrant.id, options.retainedGrantId))
            : isNull(taxFilingCaseSupportGrant.revokedAt),
        ));
        const signature = (rows: typeof currentSupportGrants) => rows.map((row) => `${row.id}:${row.staffUserId}`).sort().join('|');
        if (signature(initialSupportGrants) !== signature(currentSupportGrants)) changed('TAX_FILING_CASE_ASSIGNMENTS_CHANGED');
      }
      const result = await operation({ ...actor, staff, taxFilingCase: filing });
      // Session SHARE prevents deletion, not elapsed time. Late expiry rolls
      // back all domain writes instead of returning a stale successful result.
      await assertSessionAccess();
      return result;
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    taxFilingCaseOperationFailed(error);
  }
}

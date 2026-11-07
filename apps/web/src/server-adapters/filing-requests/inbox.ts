import 'server-only';

import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { filingRequest, filingRequestClientAccess, filingRequestSupportGrant } from '../../database/filing-requests';
import { staffAccess } from '../../database/staff';
import { resolveCurrentSession } from '../authentication/current-session';
import { getDatabase } from '../database';
import { accessDenied, changed, filingRequestOperationFailed, handlesSupport,
  inputObject, invalidInput, lockActor, uuid } from './context';

type Scope = 'client' | 'staff' | 'manager';
type Cursor = { createdAt: string; id: string };

function cursorInput(value: unknown): Cursor | undefined {
  if (value === undefined) return;
  const input = inputObject(value, ['createdAt', 'id']);
  if (typeof input.createdAt !== 'string'
    || !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(input.createdAt)) invalidInput();
  const milliseconds = input.createdAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z');
  const time = new Date(milliseconds);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== milliseconds) invalidInput();
  return { createdAt: input.createdAt, id: uuid(input.id) };
}

export async function listFilingRequests(headers: Headers, value: unknown = {}) {
  const input = inputObject(value, ['scope', 'cursor', 'limit']);
  const scope = input.scope ?? 'client';
  if (!['client', 'staff', 'manager'].includes(scope as string)) invalidInput();
  const selectedScope = scope as Scope;
  const cursor = cursorInput(input.cursor);
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) invalidInput();

  try {
    const binding = await resolveCurrentSession(headers);
    return await getDatabase().transaction(async (transaction) => {
      const { actor, assertLive } = await lockActor(transaction, binding);
      let staffRevision: number | undefined;
      if (selectedScope !== 'client') {
        const [eligibility] = await transaction.select().from(staffAccess)
          .where(eq(staffAccess.userId, actor.userId)).for('share');
        if (!handlesSupport(eligibility)
          || (selectedScope === 'manager' && !eligibility.canManageSupport)) accessDenied();
        staffRevision = eligibility.revision;
      }
      const permitted = selectedScope === 'client'
        ? sql`EXISTS (SELECT 1 FROM ${filingRequestClientAccess}
            WHERE ${filingRequestClientAccess.filingRequestId} = ${filingRequest.id}
              AND ${filingRequestClientAccess.userId} = ${actor.userId}
              AND ${filingRequestClientAccess.revokedAt} IS NULL)`
        : selectedScope === 'staff'
          ? sql`EXISTS (SELECT 1 FROM ${filingRequestSupportGrant}
              WHERE ${filingRequestSupportGrant.filingRequestId} = ${filingRequest.id}
                AND ${filingRequestSupportGrant.staffUserId} = ${actor.userId}
                AND ${filingRequestSupportGrant.staffRevision} = ${staffRevision}
                AND ${filingRequestSupportGrant.revokedAt} IS NULL)`
          : undefined;
      const after = cursor ? sql`(${filingRequest.createdAt}, ${filingRequest.id}) >
        (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : undefined;
      // Preserve PostgreSQL microseconds in cursors; JavaScript Date truncates
      // them and can skip/repeat requests that share one millisecond.
      const createdAt = sql<string>`to_char(${filingRequest.createdAt} AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const candidates = await transaction.select({ id: filingRequest.id }).from(filingRequest)
        .where(and(permitted, after)).orderBy(asc(filingRequest.createdAt), asc(filingRequest.id)).limit(limit + 1);

      // Discover only authorized bounded IDs, then lock in one stable order.
      // Never trust a permission predicate evaluated before a lock wait.
      for (const id of candidates.map((row) => row.id).sort()) {
        const [locked] = await transaction.select({ id: filingRequest.id }).from(filingRequest)
          .where(eq(filingRequest.id, id)).for('share');
        if (!locked) changed('FILING_REQUEST_ACCESS_CHANGED');
      }
      await assertLive();
      const rows = candidates.length ? await transaction.select({
        id: filingRequest.id, taxYear: filingRequest.taxYear, workflowState: filingRequest.workflowState,
        revision: filingRequest.revision, createdAt,
      }).from(filingRequest).where(and(inArray(filingRequest.id, candidates.map((row) => row.id)), permitted))
        .orderBy(asc(filingRequest.createdAt), asc(filingRequest.id)) : [];
      if (rows.length !== candidates.length || rows.some((row, index) => row.id !== candidates[index].id)) {
        changed('FILING_REQUEST_ACCESS_CHANGED');
      }
      await assertLive();
      const filingRequests = rows.slice(0, limit);
      const last = filingRequests.at(-1);
      return { filingRequests,
        nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null };
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    filingRequestOperationFailed(error);
  }
}

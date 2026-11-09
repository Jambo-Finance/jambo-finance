import 'server-only';

import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { taxFilingCase, taxFilingCaseClientAccess, taxFilingCaseSupportGrant } from '../../database/tax-filing-cases';
import { staffAccess } from '../../database/staff-access';
import { resolveCurrentSession } from '../authentication/current-session';
import { getDatabase } from '../database';
import { accessDenied, changed, taxFilingCaseOperationFailed, handlesSupport,
  inputObject, invalidInput, lockActor, uuid } from './transactions';
import type { TaxFilingCaseOperationPolicy } from './transactions';
import { supportFounderEvidence } from './support-team';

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

export async function listTaxFilingCases(headers: Headers, value: unknown = {}, policy: TaxFilingCaseOperationPolicy = {}) {
  const requestPolicy = Object.freeze({ recheckResourceAccess: policy.recheckResourceAccess });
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
      const { actor, assertSessionAccess } = await lockActor(transaction, binding, [], requestPolicy);
      let staffRevision: number | undefined;
      if (selectedScope !== 'client') {
        const [eligibility] = await transaction.select().from(staffAccess)
          .where(eq(staffAccess.userId, actor.userId)).for('share');
        if (!handlesSupport(eligibility)
          || (selectedScope === 'manager' && !eligibility.canManageSupport)) accessDenied();
        staffRevision = eligibility.revision;
      }
      const permitted = selectedScope === 'client'
        ? sql`EXISTS (SELECT 1 FROM ${taxFilingCaseClientAccess}
            WHERE ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
              AND ${taxFilingCaseClientAccess.userId} = ${actor.userId}
              AND ${taxFilingCaseClientAccess.revokedAt} IS NULL)`
        : selectedScope === 'staff'
          ? sql`EXISTS (SELECT 1 FROM ${taxFilingCaseSupportGrant}
              WHERE ${taxFilingCaseSupportGrant.taxFilingCaseId} = ${taxFilingCase.id}
                AND ${taxFilingCaseSupportGrant.staffUserId} = ${actor.userId}
                AND ${taxFilingCaseSupportGrant.staffRevision} = ${staffRevision}
                AND ${taxFilingCaseSupportGrant.revokedAt} IS NULL)`
          : undefined;
      const after = cursor ? sql`(${taxFilingCase.createdAt}, ${taxFilingCase.id}) >
        (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : undefined;
      // Preserve PostgreSQL microseconds in cursors; JavaScript Date truncates
      // them and can skip/repeat requests that share one millisecond.
      const createdAt = sql<string>`to_char(${taxFilingCase.createdAt} AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const candidates = await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
        .where(and(permitted, after)).orderBy(asc(taxFilingCase.createdAt), asc(taxFilingCase.id)).limit(limit + 1);

      // Discover only authorized bounded IDs, then lock in one stable order.
      // Never trust a permission predicate evaluated before a lock wait.
      for (const id of candidates.map((row) => row.id).sort()) {
        const [locked] = await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
          .where(eq(taxFilingCase.id, id)).for('share');
        if (!locked) changed('TAX_FILING_CASE_ACCESS_CHANGED');
      }
      await assertSessionAccess();
      const rows = candidates.length ? await transaction.select({
        id: taxFilingCase.id, taxYear: taxFilingCase.taxYear, workflowState: taxFilingCase.workflowState,
        revision: taxFilingCase.revision, createdAt,
      }).from(taxFilingCase).where(and(inArray(taxFilingCase.id, candidates.map((row) => row.id)), permitted))
        .orderBy(asc(taxFilingCase.createdAt), asc(taxFilingCase.id)) : [];
      if (rows.length !== candidates.length || rows.some((row, index) => row.id !== candidates[index].id)) {
        changed('TAX_FILING_CASE_ACCESS_CHANGED');
      }
      const page = rows.slice(0, limit);
      // Only a current internal reader receives this display fact. The active
      // primary index permits at most one row per authorized case, so this is one
      // bounded join, not a per-case directory/roster query. Never take earlier
      // user/staff locks after the case locks; names/roles are statement-time
      // labels and do not authorize a later action.
      const primaryRows = selectedScope !== 'client' && page.length ? await transaction.select({
        taxFilingCaseId: taxFilingCaseSupportGrant.taxFilingCaseId,
        userId: user.id, name: user.name, founder: supportFounderEvidence,
      }).from(taxFilingCaseSupportGrant)
        .innerJoin(staffAccess, eq(staffAccess.userId, taxFilingCaseSupportGrant.staffUserId))
        .innerJoin(user, eq(user.id, taxFilingCaseSupportGrant.staffUserId))
        .where(and(inArray(taxFilingCaseSupportGrant.taxFilingCaseId, page.map((row) => row.id)),
          eq(taxFilingCaseSupportGrant.kind, 'primary'), isNull(taxFilingCaseSupportGrant.revokedAt),
          eq(staffAccess.status, 'active'), eq(staffAccess.canHandleSupport, true),
          eq(staffAccess.revision, taxFilingCaseSupportGrant.staffRevision)))
        .limit(limit) : [];
      const primaryByCase = new Map(primaryRows.map((row) => [row.taxFilingCaseId, {
        userId: row.userId, fullName: row.name.trim() || null,
        role: row.founder ? 'founder' as const : 'supportStaff' as const,
        supportRole: 'primary' as const,
      }]));
      await assertSessionAccess();
      const taxFilingCases = page.map((row) => selectedScope === 'client'
        ? row : { ...row, primarySupport: primaryByCase.get(row.id) ?? null });
      const last = taxFilingCases.at(-1);
      return { taxFilingCases,
        nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null };
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    taxFilingCaseOperationFailed(error);
  }
}

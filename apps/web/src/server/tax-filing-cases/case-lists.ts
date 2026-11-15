import 'server-only';

import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { taxFilingCase, taxFilingCaseClientAccess, taxFilingCaseSupportGrant } from '../../database/tax-filing-cases';
import { staffAccess } from '../../database/staff-access';
import { resolveCurrentSession } from '../authentication/current-session';
import { getDatabase } from '../database';
import { accessDenied, changed, taxFilingCaseOperationFailed, handlesSupport,
  inputObject, invalidInput, lockActor, uuid } from './transactions';
import type { TaxFilingCaseOperationPolicy, TaxFilingCaseTransaction } from './transactions';
import { supportFounderEvidence } from './support-team';

type Scope = 'client' | 'staff' | 'manager';
type Cursor = { createdAt: string; id: string };
const firstPageSize = 25;

function assignedToStaff(userId: string, staffRevision: number) {
  return sql`EXISTS (SELECT 1 FROM ${taxFilingCaseSupportGrant}
    WHERE ${taxFilingCaseSupportGrant.taxFilingCaseId} = ${taxFilingCase.id}
      AND ${taxFilingCaseSupportGrant.staffUserId} = ${userId}
      AND ${taxFilingCaseSupportGrant.staffRevision} = ${staffRevision}
      AND ${taxFilingCaseSupportGrant.revokedAt} IS NULL)`;
}

function assertSameCases(expected: readonly string[], rows: readonly { id: string }[]) {
  if (rows.length !== expected.length || rows.some((row, index) => row.id !== expected[index])) {
    changed('TAX_FILING_CASE_ACCESS_CHANGED');
  }
}

async function lockCasePage(transaction: TaxFilingCaseTransaction, predicate: SQL | undefined, limit: number) {
  // Preserve page order separately from lock order. A fresh statement after
  // these locks still checks access against changes committed during the wait.
  const { rows: [page] } = await transaction.execute<{ candidate_ids: string[]; locked_ids: string[] }>(sql`
    WITH candidates AS MATERIALIZED (
      SELECT ${taxFilingCase.id} AS id, ${taxFilingCase.createdAt} AS created_at
      FROM ${taxFilingCase} ${predicate ? sql`WHERE ${predicate}` : sql``}
      ORDER BY ${taxFilingCase.createdAt}, ${taxFilingCase.id} LIMIT ${limit}
    ), locked AS MATERIALIZED (
      SELECT ${taxFilingCase.id} AS id FROM ${taxFilingCase} JOIN candidates ON candidates.id = ${taxFilingCase.id} ORDER BY ${taxFilingCase.id} FOR SHARE OF ${taxFilingCase}
    )
    SELECT ARRAY(SELECT id FROM candidates ORDER BY created_at, id) AS candidate_ids,
      ARRAY(SELECT id FROM locked ORDER BY id) AS locked_ids`);
  assertSameCases([...page.candidate_ids].sort(), page.locked_ids.map(id => ({ id })));
  return page.candidate_ids;
}

/** Caller holds the same user, session and eligibility locks as the inbox. */
export async function countStaffCasePage(
  transaction: TaxFilingCaseTransaction,
  eligibility: typeof staffAccess.$inferSelect,
  scope: 'staff' | 'manager',
  assertSessionAccess: () => Promise<unknown>,
) {
  if (!handlesSupport(eligibility) || (scope === 'manager' && !eligibility.canManageSupport)) accessDenied();
  const permitted = scope === 'staff' ? assignedToStaff(eligibility.userId, eligibility.revision) : undefined;
  const ids = await lockCasePage(transaction, permitted, firstPageSize);
  await assertSessionAccess();
  if (!ids.length) return 0;
  const rows = await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
    .where(and(inArray(taxFilingCase.id, ids), permitted))
    .orderBy(asc(taxFilingCase.createdAt), asc(taxFilingCase.id));
  assertSameCases(ids, rows);
  return rows.length;
}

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
  const limit = input.limit ?? firstPageSize;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) invalidInput();

  try {
    const binding = await resolveCurrentSession(headers);
    return await getDatabase().transaction(async (transaction) => {
      const { actor, assertSessionAccess } = await lockActor(transaction, binding, [], requestPolicy);
      let assigned: SQL | undefined;
      if (selectedScope !== 'client') {
        const [eligibility] = await transaction.select().from(staffAccess)
          .where(eq(staffAccess.userId, actor.userId)).for('share');
        if (!handlesSupport(eligibility)
          || (selectedScope === 'manager' && !eligibility.canManageSupport)) accessDenied();
        if (selectedScope === 'staff') assigned = assignedToStaff(actor.userId, eligibility.revision);
      }
      const permitted = selectedScope === 'client'
        ? sql`EXISTS (SELECT 1 FROM ${taxFilingCaseClientAccess}
            WHERE ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
              AND ${taxFilingCaseClientAccess.userId} = ${actor.userId}
              AND ${taxFilingCaseClientAccess.revokedAt} IS NULL)`
        : assigned;
      const after = cursor ? sql`(${taxFilingCase.createdAt}, ${taxFilingCase.id}) >
        (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : undefined;
      // Preserve PostgreSQL microseconds in cursors; JavaScript Date truncates
      // them and can skip/repeat requests that share one millisecond.
      const createdAt = sql<string>`to_char(${taxFilingCase.createdAt} AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const ids = await lockCasePage(transaction, and(permitted, after), limit + 1);
      await assertSessionAccess();
      // The active-primary constraint keeps this correlated label to one row.
      // It is display data; the assignment predicate and session checks authorize the page.
      const primary = transaction.select({
        person: sql`jsonb_build_object('userId', ${user.id}, 'name', ${user.name}, 'founder', ${supportFounderEvidence})`,
      }).from(taxFilingCaseSupportGrant)
        .innerJoin(staffAccess, eq(staffAccess.userId, taxFilingCaseSupportGrant.staffUserId))
        .innerJoin(user, eq(user.id, taxFilingCaseSupportGrant.staffUserId))
        .where(and(eq(taxFilingCaseSupportGrant.taxFilingCaseId, taxFilingCase.id),
          eq(taxFilingCaseSupportGrant.kind, 'primary'), isNull(taxFilingCaseSupportGrant.revokedAt),
          eq(staffAccess.status, 'active'), eq(staffAccess.canHandleSupport, true),
          eq(staffAccess.revision, taxFilingCaseSupportGrant.staffRevision)))
        .limit(1);
      const primarySupport = selectedScope === 'client'
        ? sql<null>`NULL` : sql<{ userId: string; name: string; founder: boolean } | null>`(${primary})`;
      const rows = ids.length ? await transaction.select({
        id: taxFilingCase.id, taxYear: taxFilingCase.taxYear, workflowState: taxFilingCase.workflowState,
        revision: taxFilingCase.revision, createdAt, primarySupport,
      }).from(taxFilingCase).where(and(inArray(taxFilingCase.id, ids), permitted))
        .orderBy(asc(taxFilingCase.createdAt), asc(taxFilingCase.id)) : [];
      assertSameCases(ids, rows);
      await assertSessionAccess();
      const taxFilingCases = rows.slice(0, limit).map(({ primarySupport: person, ...row }) =>
        selectedScope === 'client' ? row : { ...row, primarySupport: person ? {
          userId: person.userId, fullName: person.name.trim() || null,
          role: person.founder ? 'founder' as const : 'supportStaff' as const,
          supportRole: 'primary' as const,
        } : null });
      const last = taxFilingCases.at(-1);
      return { taxFilingCases,
        nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null };
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    taxFilingCaseOperationFailed(error);
  }
}

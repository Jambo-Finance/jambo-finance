import 'server-only';

import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { user } from '../../database/authentication';
import { taxFilingCaseSupportGrant } from '../../database/tax-filing-cases';
import { staffAccess } from '../../database/staff-access';
import { accessDenied, accountId, handlesSupport, inputObject, invalidInput,
  requireManager, uuid, withTaxFilingCase } from './transactions';
import type { TaxFilingCaseContext, TaxFilingCaseOperationPolicy } from './transactions';

type SupportRole = 'primary' | 'additional';
type TeamCursor = { supportRole: SupportRole; userId: string };
type SupportTeamRow = Pick<typeof taxFilingCaseSupportGrant.$inferSelect, 'kind'>
  & { grantId: string; userId: string; name: string; founder: boolean };

// The controlled provisioner writes this retained initial evidence atomically.
// History establishes founder identity, never current eligibility or case access.
// Keep the correlated outer ID explicitly table-qualified: Drizzle otherwise
// removes column qualifiers in a single-table projection, resolving id to the
// audit row's UUID instead of the outer Auth user's text ID.
export const supportFounderEvidence = sql<boolean>`EXISTS (SELECT 1 FROM ${auditEvent}
  WHERE ${auditEvent.subjectUserId} = ${user}.${sql.identifier('id')}
    AND ${auditEvent.action} = 'staff.bootstrap' AND ${auditEvent.actorKind} = 'bootstrap'
    AND ${auditEvent.actorUserId} IS NULL AND ${auditEvent.actorSessionId} IS NULL
    AND ${auditEvent.taxFilingCaseId} IS NULL AND ${auditEvent.resourceId} IS NULL
    AND ${auditEvent.previousRevision} IS NULL AND ${auditEvent.revision} = 1
    AND ${auditEvent.staffStatus} = 'active' AND ${auditEvent.canHandleSupport} = true
    AND ${auditEvent.canManageSupport} = true AND ${auditEvent.grantKind} IS NULL
    AND ${auditEvent.messageNumber} IS NULL)`;

function pageLimit(value: unknown): number {
  const limit = value ?? 25;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) invalidInput();
  return limit;
}

function teamCursor(value: unknown): TeamCursor | undefined {
  if (value === undefined) return;
  const input = inputObject(value, ['supportRole', 'userId']);
  if (input.supportRole !== 'primary' && input.supportRole !== 'additional') invalidInput();
  return { supportRole: input.supportRole, userId: accountId(input.userId) };
}

function person(row: { userId: string; name: string; founder: boolean }) {
  // Auth's display name is not verified legal-name evidence. A missing name must
  // remain explicit; email addresses are neither a fallback label nor authority.
  return { userId: row.userId, fullName: row.name.trim() || null,
    role: row.founder ? 'founder' as const : 'supportStaff' as const };
}

export function currentSupportGrantQuery(context: TaxFilingCaseContext, grantId?: string) {
  const staff = context.staff.get(context.actor.userId);
  if (!handlesSupport(staff)) return undefined;
  return context.transaction.select({ id: taxFilingCaseSupportGrant.id })
    .from(taxFilingCaseSupportGrant).where(and(
      eq(taxFilingCaseSupportGrant.taxFilingCaseId, context.taxFilingCase.id),
      eq(taxFilingCaseSupportGrant.staffUserId, context.actor.userId),
      eq(taxFilingCaseSupportGrant.staffRevision, staff.revision), isNull(taxFilingCaseSupportGrant.revokedAt),
      grantId ? eq(taxFilingCaseSupportGrant.id, grantId) : undefined,
    )).limit(1);
}

export async function currentSupportGrant(context: TaxFilingCaseContext, grantId?: string) {
  return (await currentSupportGrantQuery(context, grantId))?.[0];
}

export async function canPickSupportStaff(context: Pick<TaxFilingCaseContext, 'staff' | 'actor' | 'transaction'>): Promise<boolean> {
  const staff = context.staff.get(context.actor.userId);
  if (!handlesSupport(staff) || !staff.canManageSupport) return false;
  const [identity] = await context.transaction.select({ founder: supportFounderEvidence })
    .from(user).where(eq(user.id, context.actor.userId));
  return identity?.founder === true;
}

// Internal helper: caller must first authorize this case through the locked
// context. Read other people's display/eligibility facts in one statement; never
// take earlier-order user/staff locks after acquiring the case lock.
function supportTeamRows(context: TaxFilingCaseContext, limit: number, cursor?: TeamCursor) {
  const rank = sql<number>`CASE WHEN ${taxFilingCaseSupportGrant.kind} = 'primary' THEN 0 ELSE 1 END`;
  const after = cursor ? sql`(${rank}, ${user.id}) >
    (${cursor.supportRole === 'primary' ? 0 : 1}::integer, ${cursor.userId}::text)` : undefined;
  return context.transaction.select({
    grantId: sql<string>`${taxFilingCaseSupportGrant.id}`.as('grantId'),
    userId: sql<string>`${user.id}`.as('userId'),
    name: sql<string>`${user.name}`.as('name'),
    founder: supportFounderEvidence.as('founder'),
    kind: sql<SupportTeamRow['kind']>`${taxFilingCaseSupportGrant.kind}`.as('kind'),
    rank: rank.as('rank'),
  }).from(taxFilingCaseSupportGrant)
    .innerJoin(staffAccess, eq(staffAccess.userId, taxFilingCaseSupportGrant.staffUserId))
    .innerJoin(user, eq(user.id, taxFilingCaseSupportGrant.staffUserId))
    .where(and(eq(taxFilingCaseSupportGrant.taxFilingCaseId, context.taxFilingCase.id),
      isNull(taxFilingCaseSupportGrant.revokedAt), eq(staffAccess.status, 'active'),
      eq(staffAccess.canHandleSupport, true), eq(staffAccess.revision, taxFilingCaseSupportGrant.staffRevision), after))
    .orderBy(asc(rank), asc(user.id)).limit(limit + 1);
}

/** Allows Workspace to project the same bounded rows through its authority read. */
export function supportTeamProjection(context: TaxFilingCaseContext, limit: number) {
  const alias = sql.identifier('bounded_support_team');
  const column = (name: keyof SupportTeamRow | 'rank') => sql`${alias}.${sql.identifier(name)}`;
  return sql<SupportTeamRow[]>`(
    SELECT COALESCE(jsonb_agg(to_jsonb(${alias}) ORDER BY ${column('rank')}, ${column('userId')}), '[]'::jsonb)
    FROM (${supportTeamRows(context, limit)}) AS ${alias}
  )`;
}

export async function supportTeamPage(context: TaxFilingCaseContext, limit: number, cursor?: TeamCursor) {
  return formatSupportTeamPage(await supportTeamRows(context, limit, cursor), limit);
}

export function formatSupportTeamPage(rows: readonly SupportTeamRow[], limit: number) {
  const members = rows.slice(0, limit).map((row) => ({ ...person(row), grantId: row.grantId,
    supportRole: row.kind === 'primary' ? 'primary' as const : 'additional' as const }));
  const last = members.at(-1);
  return { members, nextCursor: rows.length > limit && last
    ? { supportRole: last.supportRole, userId: last.userId } : null };
}

export async function readTaxFilingCaseSupportTeam(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {}) {
  const input = inputObject(value, ['taxFilingCaseId', 'cursor', 'limit']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const cursor = teamCursor(input.cursor);
  const limit = pageLimit(input.limit);
  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: false }, async (context) => {
    const staff = context.staff.get(context.actor.userId);
    if (!(handlesSupport(staff) && staff.canManageSupport) && !await currentSupportGrant(context)) accessDenied();
    return supportTeamPage(context, limit, cursor);
  });
}

export async function listAssignableSupportStaff(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {}) {
  const input = inputObject(value, ['taxFilingCaseId', 'afterUserId', 'limit']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const after = input.afterUserId === undefined ? undefined : accountId(input.afterUserId);
  const limit = pageLimit(input.limit);
  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: false }, async (context) => {
    requireManager(context);
    if (!await canPickSupportStaff(context)) accessDenied();
    const rows = await context.transaction.select({ userId: user.id, name: user.name, founder: supportFounderEvidence })
      .from(staffAccess).innerJoin(user, eq(user.id, staffAccess.userId))
      .where(and(eq(staffAccess.status, 'active'), eq(staffAccess.canHandleSupport, true),
        after ? gt(user.id, after) : undefined)).orderBy(asc(user.id)).limit(limit + 1);
    const staff = rows.slice(0, limit).map(person);
    // A directory row is a hint, not a grant: assignSupport rechecks the selected
    // person's eligibility under locks. Concurrent name/eligibility changes may
    // change later pages; this is not a retained directory snapshot.
    return { staff, nextAfterUserId: rows.length > limit ? staff.at(-1)!.userId : null };
  });
}

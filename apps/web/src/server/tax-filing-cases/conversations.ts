import 'server-only';

import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { user } from '../../database/authentication';
import { taxFilingCaseClientAccess, taxFilingCase } from '../../database/tax-filing-cases';
import { taxFilingCaseMessage } from '../../database/tax-filing-case-messages';
import { accessDenied, accountId, boundedText, changed, handlesSupport, inputObject, invalidInput, lockTaxFilingCase, revision, uuid, withTaxFilingCase } from './transactions';
import type { ActorContext, StaffAccess, TaxFilingCaseContext, TaxFilingCaseOperationPolicy } from './transactions';
import { currentSupportGrant, currentSupportGrantQuery, formatSupportTeamPage, supportFounderEvidence,
  supportTeamPage, supportTeamProjection } from './support-team';
import { caseEmailDeliveryStates, enqueueCaseReplyNotification, readCaseEmailDelivery } from './notifications';
import type { CaseReplyNotificationWriter } from './notifications';
import { caseEmailDelivery, type CaseEmailDelivery } from './notification-state';
import { recordCaseClientReply } from './staff-notices';
import type { PracticeAuthorizationExpected } from '../../features/client-identity/practice-authorization-contracts';

function messageDto(message: typeof taxFilingCaseMessage.$inferSelect, emailDelivery: CaseEmailDelivery = 'not-requested') {
  return { id: message.id, number: message.messageNumber.toString(), authorUserId: message.authorUserId,
    body: message.body, createdAt: message.createdAt.toISOString(),
    ...(emailDelivery === 'not-requested' ? {} : { emailDelivery }) };
}

export async function replyAsStaff(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {},
  notify: CaseReplyNotificationWriter = enqueueCaseReplyNotification) {
  const input = inputObject(value, ['taxFilingCaseId', 'grantId', 'clientRequestId', 'body']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const grantId = uuid(input.grantId);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: true }, async (context) => {
    if (!await currentSupportGrant(context, grantId)) accessDenied();
    // A revoked retry cannot retrieve its previous message, and a queued reply
    // cannot adopt a newly issued grant just because the person is still staff.
    return appendMessage(context, requestId, body, 'support', notify);
  });
}

export async function replyAsClient(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {},
  notify: CaseReplyNotificationWriter = enqueueCaseReplyNotification) {
  const input = inputObject(value, ['taxFilingCaseId', 'membershipRevision', 'clientRequestId', 'body']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const membershipRevision = revision(input.membershipRevision);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: true },
    context => appendClientReply(context, membershipRevision, requestId, body, notify));
}

async function appendClientReply(context: TaxFilingCaseContext, membershipRevision: number, requestId: string, body: string,
  notify: CaseReplyNotificationWriter | null) {
  // Recheck the generation before any retry lookup. A later grant cannot
  // adopt a queued message from a previous period of access.
  const [membership] = await context.transaction.select({ revision: taxFilingCaseClientAccess.revision })
    .from(taxFilingCaseClientAccess).where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, context.taxFilingCase.id),
      eq(taxFilingCaseClientAccess.userId, context.actor.userId),
      eq(taxFilingCaseClientAccess.revision, membershipRevision), isNull(taxFilingCaseClientAccess.revokedAt)));
  if (!membership) accessDenied();
  return appendMessage(context, requestId, body, 'client', notify);
}

type ReviewedPageQuestion = Readonly<{
  expected: Pick<PracticeAuthorizationExpected, 'taxFilingCaseId' | 'taxYear' | 'returnVersionId' | 'returnRevision'
    | 'reviewRevision' | 'returnCopy' | 'form8879'>;
  membershipRevision: number;
  taxFilingCaseId: string; taxYear: number; returnVersionId: string; reviewRevision: number; artifactVersionId: string;
  form: 'return' | 'form-8879'; page: number; locale: 'en' | 'sw'; clientRequestId: string; body: string;
}>;

/** Signing owns the page receipt and current signer checks around this call
 * under the same Case write lock. Never take expected from a request body.
 * The return number is unique within this case. The message grants no access. */
export async function appendReviewedPageQuestion(context: TaxFilingCaseContext, input: ReviewedPageQuestion) {
  const { expected, form, locale, page } = input;
  if ((form !== 'return' && form !== 'form-8879') || (locale !== 'en' && locale !== 'sw')
    || !Number.isSafeInteger(page) || page < 1 || page > 20) invalidInput();
  if (context.taxFilingCase.id !== expected.taxFilingCaseId || context.taxFilingCase.taxYear !== expected.taxYear
    || input.taxFilingCaseId !== expected.taxFilingCaseId || input.taxYear !== expected.taxYear) accessDenied();
  const artifact = form === 'return' ? expected.returnCopy : expected.form8879;
  if (uuid(input.returnVersionId) !== expected.returnVersionId || revision(input.reviewRevision) !== expected.reviewRevision
    || uuid(input.artifactVersionId) !== artifact.artifactVersionId) changed('RETURN_CHANGED');
  const version = revision(expected.returnRevision);
  const label = locale === 'sw'
    ? `Nakala ya ritani namba ${version}${form === 'form-8879' ? ' · Fomu 8879' : ''} · Ukurasa wa ${page}`
    : `Return copy ${version}${form === 'form-8879' ? ' · Form 8879' : ''} · Page ${page}`;
  const body = boundedText(`${expected.taxYear} · ${label}\n${boundedText(input.body, 32768)}`, 32768);
  // This practice action is private to the conversation. It never creates
  // a delivery or Staff alert, even if ordinary reply notifications are on.
  return appendClientReply(context, revision(input.membershipRevision), uuid(input.clientRequestId), body, null);
}

async function appendMessage(context: TaxFilingCaseContext, requestId: string, body: string,
  senderKind: 'support' | 'client', notify: CaseReplyNotificationWriter | null) {
  const taxFilingCaseId = context.taxFilingCase.id;
  const [previous] = await context.transaction.select().from(taxFilingCaseMessage).where(and(
    eq(taxFilingCaseMessage.taxFilingCaseId, taxFilingCaseId), eq(taxFilingCaseMessage.authorUserId, context.actor.userId),
    eq(taxFilingCaseMessage.clientRequestId, requestId),
  ));
  if (previous) {
    if (previous.body !== body) changed('REQUEST_KEY_REUSED');
    if (!notify) return messageDto(previous);
    const states = await readCaseEmailDelivery(context.transaction, taxFilingCaseId, [previous.id],
      senderKind === 'client' ? context.actor.userId : undefined);
    return messageDto(previous, states.get(previous.id));
  }
  await context.assertSessionAccess();
  const [counter] = await context.transaction.update(taxFilingCase).set({
    lastMessageNumber: sql`${taxFilingCase.lastMessageNumber} + 1`, updatedAt: sql`clock_timestamp()`,
  }).where(eq(taxFilingCase.id, taxFilingCaseId)).returning({ number: taxFilingCase.lastMessageNumber });
  const [message] = await context.transaction.insert(taxFilingCaseMessage).values({
    taxFilingCaseId, messageNumber: counter.number, authorUserId: context.actor.userId,
    clientRequestId: requestId, body,
  }).returning();
  await context.transaction.insert(auditEvent).values({
    actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
    taxFilingCaseId, resourceId: message.id, action: 'message.created', requestId, messageNumber: counter.number,
  });
  if (!notify) return messageDto(message);
  const emailDelivery = await notify(context, message, senderKind);
  if (senderKind === 'client') await recordCaseClientReply(context, message);
  return messageDto(message, senderKind === 'client' ? 'not-requested' : emailDelivery);
}

function messageCursor(after: unknown) {
  if (typeof after !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(after)
    || BigInt(after) > BigInt('9223372036854775807')) invalidInput();
  return BigInt(after);
}

export async function readTaxFilingCaseConversation(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {}) {
  const input = inputObject(value, ['taxFilingCaseId', 'after', 'limit']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const after = messageCursor(input.after ?? '0');
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();

  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: false },
    context => readConversationPage(context, after, limit));
}

/** Polling is a read of one admitted Staff thread, with no session activity. */
export async function readStaffCaseMessages(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy) {
  const input = inputObject(value, ['taxFilingCaseId', 'after', 'grantId', 'expectedViewerUserId', 'expectedViewerSessionId']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const after = messageCursor(input.after);
  const grantId = uuid(input.grantId);
  const userId = accountId(input.expectedViewerUserId);
  const sessionId = accountId(input.expectedViewerSessionId);
  const guard = policy.lockStaffReadAccess;
  if (!guard) accessDenied();
  const { lockWorkspaceMembershipForAdmittedDashboard } = await import('../staff-workspace/access');
  return withTaxFilingCase(headers, taxFilingCaseId, { write: false, async lockStaffReadAccess(transaction, binding) {
    if (binding.userId !== userId || binding.sessionId !== sessionId) accessDenied();
    const assertCurrent = await guard(transaction, binding);
    await lockWorkspaceMembershipForAdmittedDashboard(transaction, binding);
    return assertCurrent;
  } }, async context => {
    const grant = currentSupportGrantQuery(context, grantId)?.as('admitted_case_grant');
    if (!grant) accessDenied();
    const limit = 25;
    const page = messagePageQuery(context, after, limit).as('case_message_page');
    const rows = await context.transaction.select().from(grant)
      .leftJoin(page, sql`true`).orderBy(asc(page.messageNumber));
    // An active grant with no new messages has one null page row.
    if (!rows.length) accessDenied();
    const messages = rows.flatMap(({ case_message_page: message }) => message ? [message] : []);
    return { taxFilingCaseId, ...await formatMessagePage(context, messages, limit) };
  });
}

/** The Workspace caller holds current admission and this actor's eligibility.
 * It checks the session again after the projection, before returning anything. */
export async function readWorkspaceCaseConversation(
  actor: ActorContext,
  eligibility: StaffAccess,
  scope: 'staff' | 'manager',
  taxFilingCaseId: string,
) {
  if (eligibility.userId !== actor.actor.userId || !handlesSupport(eligibility)
    || (scope === 'manager' && !eligibility.canManageSupport)) accessDenied();
  const taxFilingCase = await lockTaxFilingCase(actor.transaction, taxFilingCaseId, false);
  await actor.assertSessionAccess();
  return readConversationPage({ ...actor, taxFilingCase, staff: new Map([[eligibility.userId, eligibility]]) }, BigInt(0), 25, scope);
}

async function readConversationPage(context: TaxFilingCaseContext, after: bigint, limit: number,
  workspaceScope?: 'staff' | 'manager') {
  const { id: taxFilingCaseId } = context.taxFilingCase;
  const staff = context.staff.get(context.actor.userId);
  const manageSupport = workspaceScope !== 'staff' && handlesSupport(staff) && staff.canManageSupport;
  const grant = currentSupportGrantQuery(context);
  const membership = context.transaction.select({ revision: taxFilingCaseClientAccess.revision })
    .from(taxFilingCaseClientAccess).where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCaseId),
      eq(taxFilingCaseClientAccess.userId, context.actor.userId), isNull(taxFilingCaseClientAccess.revokedAt))).limit(1);
  const rosterLimit = 25;
  const rosterAllowed = manageSupport ? sql`TRUE` : grant ? sql`EXISTS (${grant})` : sql`FALSE`;
  // Client-only hosts need no roster subquery. The guarded projection reads
  // roster rows only when the post-lock snapshot admits an internal viewer.
  const roster = workspaceScope !== undefined || manageSupport || grant !== undefined
    ? sql<NonNullable<Parameters<typeof formatSupportTeamPage>[0]>>`
    CASE WHEN ${rosterAllowed} THEN ${supportTeamProjection(context, rosterLimit)} ELSE '[]'::jsonb END`
    : sql<null>`NULL`;
  // These are independent facts on the same post-lock snapshot. Read them
  // together, including the founder evidence that governs the picker.
  const [authority] = await context.transaction.select({
    grantId: grant ? sql<string | null>`(${grant})` : sql<null>`NULL`,
    membershipRevision: sql<number | null>`(${membership})`,
    pickSupportStaff: manageSupport ? supportFounderEvidence : sql<boolean>`false`,
    roster,
  }).from(user).where(eq(user.id, context.actor.userId));
  if (!authority) accessDenied();
  const { grantId, membershipRevision, pickSupportStaff } = authority;
  if (workspaceScope && !manageSupport && !grantId) accessDenied();
  let access: { kind: 'manager' | 'staff' | 'client'; grantId?: string; membershipRevision?: number };
  if (manageSupport) access = { kind: 'manager' };
  else if (grantId) access = { kind: 'staff', grantId };
  else if (membershipRevision !== null) access = { kind: 'client', membershipRevision };
  else accessDenied();
  const page = access.kind !== 'client'
    ? await readWorkspaceMessagePage(context, after, limit)
    : await readMessagePage(context, after, limit, context.actor.userId);
  // Reading/management and each reply mode are independent. These are current
  // UI hints, not credentials; every subsequent mutation rechecks its own grant.
  const internal = access.kind !== 'client';
  return { taxFilingCase: context.taxFilingCase, access,
    permissions: { manageSupport, staffReply: grantId ? { grantId } : null,
      clientReply: membershipRevision === null ? null : { membershipRevision },
      ...(internal ? { pickSupportStaff } : {}) },
    ...(internal ? { supportTeam: authority.roster === null ? await supportTeamPage(context, rosterLimit)
      : formatSupportTeamPage(authority.roster, rosterLimit) } : {}), ...page };
}

function messagePageQuery(context: TaxFilingCaseContext, after: bigint, limit: number) {
  return context.transaction.select().from(taxFilingCaseMessage).where(and(
    eq(taxFilingCaseMessage.taxFilingCaseId, context.taxFilingCase.id), gt(taxFilingCaseMessage.messageNumber, after),
  )).orderBy(asc(taxFilingCaseMessage.messageNumber)).limit(limit + 1);
}

/** Caller has admitted an internal viewer under the Case row lock. */
async function readWorkspaceMessagePage(context: TaxFilingCaseContext, after: bigint, limit: number) {
  const { transaction } = context;
  const bounded = transaction.$with('bounded_case_messages').as(messagePageQuery(context, after, limit));
  const page = transaction.$with('visible_case_messages').as(
    transaction.select().from(bounded).orderBy(asc(bounded.messageNumber)).limit(limit));
  // The delivery lookup is confined to the visible page, excluding the
  // lookahead row. The same transaction still rechecks the session at exit.
  const rows = await transaction.with(bounded, page).select({
    message: { id: page.id, taxFilingCaseId: page.taxFilingCaseId, messageNumber: page.messageNumber,
      authorUserId: page.authorUserId, clientRequestId: page.clientRequestId, body: page.body, createdAt: page.createdAt },
    deliveryStates: caseEmailDeliveryStates(transaction, context.taxFilingCase.id, page.id),
    hasMore: sql<boolean>`(SELECT count(*) > ${limit} FROM ${bounded})`,
  }).from(page).orderBy(asc(page.messageNumber));
  const messages = rows.map(({ message, deliveryStates }) => messageDto(message, caseEmailDelivery(deliveryStates)));
  return { messages, nextAfter: rows[0]?.hasMore ? messages.at(-1)!.number : null };
}

async function readMessagePage(context: TaxFilingCaseContext, after: bigint, limit: number, recipientUserId?: string) {
  const messages = await messagePageQuery(context, after, limit);
  return formatMessagePage(context, messages, limit, recipientUserId);
}

async function formatMessagePage(context: TaxFilingCaseContext, messages: (typeof taxFilingCaseMessage.$inferSelect)[],
  limit: number, recipientUserId?: string) {
  const visible = messages.slice(0, limit);
  const states = await readCaseEmailDelivery(context.transaction, context.taxFilingCase.id,
    visible.map(message => message.id), recipientUserId);
  const page = visible.map(message => messageDto(message, states.get(message.id)));
  return { messages: page, nextAfter: messages.length > limit ? page[page.length - 1].number : null };
}

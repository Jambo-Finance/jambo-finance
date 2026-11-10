import 'server-only';

import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { taxFilingCaseMessage } from '../../database/tax-filing-case-messages';
import { selectAccountSessionPolicy } from '../authentication/account-session-policy';
import { recheckSessionAccess } from '../authentication/session-access';
import { replyAsClient } from './conversations';
import { rememberClientNotificationLocale } from './notification-preferences';
import { readCaseEmailDelivery } from './notifications';
import { accessDenied, accountId, inputObject, invalidInput, uuid, withTaxFilingCase } from './transactions';
import type { TaxFilingCaseOperationPolicy } from './transactions';

type ExpectedViewer = { userId: string; sessionId: string };

function expectedViewer(input: Record<string, unknown>): ExpectedViewer {
  return { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) };
}

/** Equality preconditions bind an already-open Account screen to its native
 * viewer; they never create an actor or confer membership. Check after every
 * lock wait, before a retry/write and before completing the protected result. */
function accountPolicy(expected: ExpectedViewer, policy: TaxFilingCaseOperationPolicy): TaxFilingCaseOperationPolicy {
  return { recheckResourceAccess: async (transaction, binding) => {
    if (binding.userId !== expected.userId || binding.sessionId !== expected.sessionId) accessDenied();
    const current = await selectAccountSessionPolicy(transaction, binding.userId);
    await recheckSessionAccess(transaction, binding, { policy: current, action: 'resource' });
    await policy.recheckResourceAccess?.(transaction, binding);
  } };
}

function authorName(value: string | null): string | null {
  return value?.trim() || null;
}

/** The client surface always requires its own current client membership. A
 * founder/Staff role on the same account is not an alternative admission path. */
export async function readClientCaseConversation(headers: Headers, value: unknown,
  policy: TaxFilingCaseOperationPolicy = {}) {
  const input = inputObject(value, ['taxFilingCaseId', 'after', 'limit', 'expectedViewerUserId', 'expectedViewerSessionId']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const expected = expectedViewer(input);
  const after = input.after ?? '0';
  if (typeof after !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(after)
    || BigInt(after) > BigInt('9223372036854775807')) invalidInput();
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();
  const requestHeaders = new Headers(headers);

  return withTaxFilingCase(requestHeaders, taxFilingCaseId,
    { ...accountPolicy(expected, policy), write: false }, async context => {
      // The wrapper already holds the case lock. All client membership writers
      // take its conflicting lock before changing the retained generation.
      const [membership] = await context.transaction.select({ revision: taxFilingCaseClientAccess.revision })
        .from(taxFilingCaseClientAccess).where(and(
          eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCaseId),
          eq(taxFilingCaseClientAccess.userId, context.actor.userId),
          isNull(taxFilingCaseClientAccess.revokedAt),
        ));
      if (!membership) accessDenied();
      // This POST read also remembers this admitted client's presentation
      // preference. The conditional upsert changes no row for unchanged locale
      // and membership generation, and does not grant any notification/access right.
      await rememberClientNotificationLocale(context.transaction, { taxFilingCaseId,
        userId: context.actor.userId, membershipRevision: membership.revision, headers: requestHeaders });
      const rows = await context.transaction.select({
        id: taxFilingCaseMessage.id, messageNumber: taxFilingCaseMessage.messageNumber,
        authorUserId: taxFilingCaseMessage.authorUserId, authorName: user.name,
        body: taxFilingCaseMessage.body, createdAt: taxFilingCaseMessage.createdAt,
      }).from(taxFilingCaseMessage).leftJoin(user, eq(user.id, taxFilingCaseMessage.authorUserId))
        .where(and(eq(taxFilingCaseMessage.taxFilingCaseId, taxFilingCaseId),
          gt(taxFilingCaseMessage.messageNumber, BigInt(after))))
        .orderBy(asc(taxFilingCaseMessage.messageNumber)).limit(limit + 1);
      const visible = rows.slice(0, limit);
      const deliveries = await readCaseEmailDelivery(context.transaction, taxFilingCaseId,
        visible.map(row => row.id), context.actor.userId);
      const messages = visible.map(row => ({
        id: row.id, number: row.messageNumber.toString(), authorUserId: row.authorUserId,
        authorName: authorName(row.authorName), body: row.body, createdAt: row.createdAt.toISOString(),
        emailDelivery: deliveries.get(row.id) ?? 'not-requested',
      }));
      return { viewerUserId: context.actor.userId, viewerSessionId: context.actor.sessionId,
        workspace: { taxFilingCase: context.taxFilingCase, membershipRevision: membership.revision,
          messages, nextAfter: rows.length > limit ? messages[messages.length - 1].number : null } };
    });
}

/** Reuse the canonical client append/retry/audit transaction. The extra viewer
 * preconditions are deliberately not passed as native service authority. */
export async function replyToClientCaseConversation(headers: Headers, value: unknown,
  policy: TaxFilingCaseOperationPolicy = {}) {
  const input = inputObject(value, ['taxFilingCaseId', 'membershipRevision', 'clientRequestId', 'body',
    'expectedViewerUserId', 'expectedViewerSessionId']);
  const expected = expectedViewer(input);
  let viewer: { userId: string; sessionId: string; name: string | null } | undefined;
  const currentPolicy = accountPolicy(expected, { recheckResourceAccess: async (transaction, binding) => {
    await policy.recheckResourceAccess?.(transaction, binding);
    const [account] = await transaction.select({ name: user.name }).from(user).where(eq(user.id, binding.userId));
    if (!account) accessDenied();
    viewer = { userId: binding.userId, sessionId: binding.sessionId, name: authorName(account.name) };
  } });
  const message = await replyAsClient(new Headers(headers), {
    taxFilingCaseId: input.taxFilingCaseId, membershipRevision: input.membershipRevision,
    clientRequestId: input.clientRequestId, body: input.body,
  }, currentPolicy);
  if (!viewer) throw new Error('The client conversation did not establish its viewer.');
  return { viewerUserId: viewer.userId, viewerSessionId: viewer.sessionId,
    message: { ...message, authorName: viewer.name } };
}

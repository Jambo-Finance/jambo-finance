import 'server-only';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, ne, notExists, sql, type SQLWrapper } from 'drizzle-orm';
import { enqueueCaseReply, enqueueCaseSupportQueueNotice, fromDrizzle } from '@jambo-finance/mail/queue';
import { mailDelivery } from '@jambo-finance/mail/delivery-schema';
import { canonicalEmail, canonicalOrigin } from '@jambo-finance/mail/config';
import { readDeliveryKey } from '@jambo-finance/mail/crypto';
import { user } from '../../database/authentication';
import { taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { taxFilingCaseNotificationPreference } from '../../database/tax-filing-case-notifications';
import type { taxFilingCaseMessage } from '../../database/tax-filing-case-messages';
import type { TaxFilingCaseContext, TaxFilingCaseTransaction } from './transactions';
import { renderCaseReplyNotification } from './notification-content';
import { caseEmailDelivery, type CaseEmailDelivery } from './notification-state';

type Message = typeof taxFilingCaseMessage.$inferSelect;
export type CaseReplyNotificationWriter = (context: TaxFilingCaseContext, message: Message,
  senderKind: 'support' | 'client') => Promise<CaseEmailDelivery>;

/** The portal writer holds the case row lock across the message and this intent.
 * Retained messages have no contribution role, so activation starts a new notice
 * boundary. The queue also enforces one notice per case. */
async function enqueueFirstCaseSupportNotice(context: TaxFilingCaseContext, message: Message, origin: string) {
  const { transaction } = context;
  const existing = transaction.select({ id: mailDelivery.id }).from(mailDelivery).where(and(
    eq(mailDelivery.kind, 'case-support-queue'), eq(mailDelivery.sourceId, message.taxFilingCaseId),
  ));
  const [candidate] = await transaction.select({ locale: taxFilingCaseNotificationPreference.locale })
    .from(taxFilingCaseClientAccess).leftJoin(taxFilingCaseNotificationPreference, and(
      eq(taxFilingCaseNotificationPreference.taxFilingCaseId, taxFilingCaseClientAccess.taxFilingCaseId),
      eq(taxFilingCaseNotificationPreference.userId, taxFilingCaseClientAccess.userId),
      eq(taxFilingCaseNotificationPreference.membershipRevision, taxFilingCaseClientAccess.revision),
    )).where(and(
      eq(taxFilingCaseClientAccess.taxFilingCaseId, message.taxFilingCaseId),
      eq(taxFilingCaseClientAccess.userId, context.actor.userId),
      isNull(taxFilingCaseClientAccess.revokedAt), notExists(existing),
    ));
  if (!candidate) return;
  await enqueueCaseSupportQueueNotice(fromDrizzle(transaction, sql), {
    taxFilingCaseId: message.taxFilingCaseId, messageId: message.id,
    locale: candidate.locale ?? 'en', origin,
  });
}

/** Only canonical message IDs are enqueued; the protected caller's transaction
 * owns both intent and queue insertion. No network send occurs under its locks. */
export function createCaseReplyNotificationWriter(options: {
  origin: string; deliveryKey: Buffer; caseSupportQueueNoticeEnabled?: boolean;
}): CaseReplyNotificationWriter {
  const origin = canonicalOrigin(options.origin);
  return async (context, message, senderKind) => {
    if (message.taxFilingCaseId !== context.taxFilingCase.id || message.authorUserId !== context.actor.userId) {
      throw new Error('The notification must belong to this case contribution.');
    }
    if (options.caseSupportQueueNoticeEnabled && senderKind === 'client') {
      await enqueueFirstCaseSupportNotice(context, message, origin);
    }
    const transaction = context.transaction;
    // Do not acquire recipient user locks after the case lock. A concurrent
    // email change may make this snapshot stale; worker eligibility cancels it.
    const recipients = await transaction.select({ userId: user.id, email: user.email,
      revision: taxFilingCaseClientAccess.revision, locale: taxFilingCaseNotificationPreference.locale,
      preferenceRevision: taxFilingCaseNotificationPreference.membershipRevision,
    }).from(taxFilingCaseClientAccess).innerJoin(user, eq(user.id, taxFilingCaseClientAccess.userId))
      .leftJoin(taxFilingCaseNotificationPreference, and(
        eq(taxFilingCaseNotificationPreference.taxFilingCaseId, taxFilingCaseClientAccess.taxFilingCaseId),
        eq(taxFilingCaseNotificationPreference.userId, taxFilingCaseClientAccess.userId)))
      .where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, message.taxFilingCaseId),
        isNull(taxFilingCaseClientAccess.revokedAt), eq(user.emailVerified, true), ne(user.id, message.authorUserId)))
      .limit(51);
    if (recipients.length > 50) throw new Error('The case mail recipient batch exceeds its reviewed bound.');
    if (!recipients.length) return 'not-requested';
    const [author] = await transaction.select({ name: user.name }).from(user).where(eq(user.id, message.authorUserId));
    if (!author) throw new Error('The retained case author is unavailable.');
    const db = fromDrizzle(transaction, sql);
    const expiresAt = new Date(message.createdAt.getTime() + 604_800_000);
    const rendered = new Map<string, Awaited<ReturnType<typeof renderCaseReplyNotification>>>();
    for (const recipient of recipients) {
      const locale = recipient.preferenceRevision === recipient.revision && recipient.locale === 'sw' ? 'sw' : 'en';
      if (!rendered.has(locale)) rendered.set(locale, await renderCaseReplyNotification({
        taxFilingCaseId: message.taxFilingCaseId, senderName: author.name, senderKind,
        body: message.body, locale, origin, sentAt: message.createdAt,
      }));
      await enqueueCaseReply(db, { deliveryId: randomUUID(), taxFilingCaseId: message.taxFilingCaseId,
        messageId: message.id, recipientUserId: recipient.userId, membershipRevision: recipient.revision,
        recipientEmail: canonicalEmail(recipient.email), locale, origin, expiresAt, rendered: rendered.get(locale)!,
      }, { deliveryKey: options.deliveryKey, now: () => message.createdAt });
    }
    return 'queued';
  };
}

export const enqueueCaseReplyNotification: CaseReplyNotificationWriter = async (context, message, senderKind) => {
  // Local, tunnel and deployed instances share a queue. Mail destinations use
  // its configured canonical portal, independently of the request's origin.
  const origin = canonicalOrigin(process.env.PUBLIC_APP_ORIGIN ?? '');
  const deliveryKey = readDeliveryKey(process.env.MAIL_DELIVERY_KEY);
  try {
    return await createCaseReplyNotificationWriter({ origin, deliveryKey,
      caseSupportQueueNoticeEnabled: process.env.CASE_SUPPORT_QUEUE_NOTICE_ENABLED === 'true',
    })(context, message, senderKind);
  } finally { deliveryKey.fill(0); }
};

function caseReplyDeliveries(taxFilingCaseId: string, recipientUserId?: string) {
  return and(eq(mailDelivery.kind, 'case-reply'), eq(mailDelivery.taxFilingCaseId, taxFilingCaseId),
    recipientUserId === undefined ? undefined : eq(mailDelivery.requesterUserId, recipientUserId));
}

/** Project only delivery states for an admitted Workspace message row. */
export function caseEmailDeliveryStates(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string, messageId: SQLWrapper) {
  const states = transaction.select({ state: mailDelivery.state }).from(mailDelivery)
    .where(and(caseReplyDeliveries(taxFilingCaseId), eq(mailDelivery.caseMessageId, messageId)));
  return sql<string[]>`ARRAY(${states})`;
}

/** Client reads select only their own email copy. Staff sees aggregate progress
 * after its independent case authorization, with no addresses/provider IDs. */
export async function readCaseEmailDelivery(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string,
  messageIds: readonly string[], recipientUserId?: string): Promise<Map<string, CaseEmailDelivery>> {
  if (!messageIds.length) return new Map();
  const rows = await transaction.select({ messageId: mailDelivery.caseMessageId, state: mailDelivery.state })
    .from(mailDelivery).where(and(caseReplyDeliveries(taxFilingCaseId, recipientUserId),
      inArray(mailDelivery.caseMessageId, [...messageIds])));
  const groups = new Map<string, string[]>();
  for (const row of rows) if (row.messageId) {
    const group = groups.get(row.messageId) ?? []; group.push(row.state); groups.set(row.messageId, group);
  }
  return new Map(messageIds.map(id => [id, caseEmailDelivery(groups.get(id) ?? [])]));
}

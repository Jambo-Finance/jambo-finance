import 'server-only';

import { canonicalEmail } from '@jambo-finance/mail/config';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { taxFilingCaseNotificationPreference as preference } from '../../database/tax-filing-case-notifications';
import { taxFilingCase as filing, taxFilingCaseClientAccess as access } from '../../database/tax-filing-cases';
import type { getIntakeMockConfiguration } from './intake-mock-runtime';
import type { PreparationFactsPolicy } from './preparation-facts';
import type { TaxFilingCaseTransaction } from './transactions';

export type ReplacementNoticePublication = Readonly<{
  replacementRequestId: string;
  taxFilingCaseId: string;
  recipientUserId: string;
  membershipRevision: number;
  recipientEmail: string;
  locale: 'en' | 'sw';
  origin: string;
}>;

/** The caller holds the Case lock. The named primary filer is the only
 * possible recipient, and the preference belongs to this access revision. */
export async function readPrimaryCaseNoticeRecipientInTransaction(transaction: TaxFilingCaseTransaction,
  taxFilingCaseId: string, recipientUserId?: string, additionalAuthority?: SQL<boolean>): Promise<Pick<ReplacementNoticePublication,
    'recipientUserId' | 'membershipRevision' | 'recipientEmail' | 'locale'> | null> {
  const [recipient] = await transaction.select({ userId: user.id, email: user.email, membershipRevision: access.revision,
    locale: preference.locale }).from(filing)
    .innerJoin(access, and(eq(access.taxFilingCaseId, filing.id), eq(access.userId, filing.createdByUserId), isNull(access.revokedAt)))
    .innerJoin(user, and(eq(user.id, access.userId), eq(user.emailVerified, true)))
    .leftJoin(preference, and(eq(preference.taxFilingCaseId, filing.id), eq(preference.userId, user.id),
      eq(preference.membershipRevision, access.revision)))
    .where(and(eq(filing.id, taxFilingCaseId), recipientUserId === undefined ? undefined : eq(filing.createdByUserId, recipientUserId),
      additionalAuthority)).limit(1);
  if (!recipient) return null;
  return { recipientUserId: recipient.userId, membershipRevision: recipient.membershipRevision,
    recipientEmail: canonicalEmail(recipient.email), locale: recipient.locale === 'sw' ? 'sw' : 'en' };
}

export { readPrimaryCaseNoticeRecipientInTransaction as readReplacementNoticeRecipientInTransaction };

/** A local operator can capture this one fictional case's durable notice. */
export function localReplacementNoticeCapture(configuration: ReturnType<typeof getIntakeMockConfiguration>,
  origin: string, localOrigin: string | undefined, environment = process.env): PreparationFactsPolicy['replacementNotice'] {
  const caseId = environment.JAMBO_LOCAL_REPLACEMENT_NOTICE_CAPTURE_CASE_ID;
  if (environment.NODE_ENV !== 'development' || localOrigin !== origin || !configuration?.replacementReceipts
    || !caseId || configuration.secondPractice?.caseId !== caseId || !configuration.caseIds.includes(caseId)
    || environment.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED !== 'false' || environment.CASE_SUPPORT_QUEUE_NOTICE_ENABLED !== 'false'
    || environment.MAIL_WAKE_RELAY_SECRET) return undefined;
  const local = new URL(origin);
  if (local.protocol !== 'http:' || local.hostname !== 'localhost' || !local.port) return undefined;

  return { caseId, origin, async enqueue(transaction, publication) {
    if (publication.taxFilingCaseId !== caseId || publication.origin !== origin
      || publication.recipientEmail !== configuration.secondPractice?.clientEmail) {
      throw new Error('Exact fictional replacement capture scope required.');
    }
    const { enqueueReplacementNeededNotice, fromDrizzle } = await import('@jambo-finance/mail/queue');
    return enqueueReplacementNeededNotice(fromDrizzle(transaction, sql), publication, 'capture-only');
  } };
}

import 'server-only';

import { sql } from 'drizzle-orm';
import { taxFilingCaseNotificationPreference } from '../../database/tax-filing-case-notifications';
import type { TaxFilingCaseTransaction } from './transactions';

/** Called only after the client surface has established this exact membership.
 * A presentation header never supplies identity, participation or mail rights. */
export async function rememberClientNotificationLocale(transaction: TaxFilingCaseTransaction, input: {
  taxFilingCaseId: string; userId: string; membershipRevision: number; headers: Headers;
}) {
  const locale = input.headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en';
  await transaction.insert(taxFilingCaseNotificationPreference).values({
    taxFilingCaseId: input.taxFilingCaseId, userId: input.userId,
    membershipRevision: input.membershipRevision, locale,
  }).onConflictDoUpdate({
    target: [taxFilingCaseNotificationPreference.taxFilingCaseId, taxFilingCaseNotificationPreference.userId],
    set: { membershipRevision: input.membershipRevision, locale, updatedAt: sql`clock_timestamp()` },
    setWhere: sql`${taxFilingCaseNotificationPreference.membershipRevision} <> ${input.membershipRevision}
      OR ${taxFilingCaseNotificationPreference.locale} <> ${locale}`,
  });
}

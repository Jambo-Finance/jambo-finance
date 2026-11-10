import { getEmailContent } from '../../email/copy';
import { renderEmail } from '../../email/render';
import type { EmailLocale } from '../../email/types';
import english from '../../../message-catalogs/emails/case-reply/en.json';
import swahili from '../../../message-catalogs/emails/case-reply/sw.json';

export type CaseReplyContent = Readonly<{
  taxFilingCaseId: string; senderName: string | null; senderKind: 'support' | 'client';
  body: string; locale: EmailLocale; origin: string; sentAt: Date;
}>;

/** Pure rendering snapshots the authorized public reply; it never sends mail or
 * turns the portal link into an access token. Original files stay in the portal. */
export async function renderCaseReplyNotification(input: CaseReplyContent) {
  const id = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(input.taxFilingCaseId);
  if (id?.[0] !== input.taxFilingCaseId
    || !['en', 'sw'].includes(input.locale) || !['support', 'client'].includes(input.senderKind)
    || typeof input.body !== 'string' || !input.body.trim() || input.body.includes('\u0000')
    || input.body !== input.body.toWellFormed() || Buffer.byteLength(input.body, 'utf8') > 32_768) {
    throw new Error('A bounded public case reply is required.');
  }
  const origin = new URL(input.origin);
  const loopback = origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname) && origin.port !== '';
  if (origin.origin !== input.origin || origin.username || origin.password
    || (origin.protocol !== 'https:' && !loopback)) throw new Error('An exact configured portal origin is required.');
  const labels = input.locale === 'sw' ? swahili : english;
  const senderName = input.senderName?.trim() || labels.missingSender;
  const actionUrl = new URL(`/${input.locale}/account/tax-filing-cases/${input.taxFilingCaseId.toLowerCase()}/conversation`, origin).href;
  return renderEmail({ template: 'case-reply', locale: input.locale, sentAt: input.sentAt, actionUrl,
    content: getEmailContent('case-reply', input.locale, {
      caseReference: input.taxFilingCaseId.toLowerCase(), senderName,
      senderRole: labels.senderRoles[input.senderKind], message: input.body,
    }),
  });
}

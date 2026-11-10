import { render, toPlainText } from 'react-email';
import { GuidingThreadEmail } from './components/guiding-thread-email.js';
import type { EmailContent, EmailVerificationCodeContent, RenderedEmail } from './types.js';
import type { DeliveryRecord } from './contracts.js';
import { canonicalOrigin, requireLocale, requireUuid } from './config.js';
import en from './message-catalogs/general-support/en.json' with { type: 'json' };
import sw from './message-catalogs/general-support/sw.json' with { type: 'json' };

export async function renderDeliveryEmail(record: DeliveryRecord, sentAt: Date, code?: string): Promise<RenderedEmail> {
  if (record.kind === 'case-reply') throw new Error('Case reply rendering requires its authenticated snapshot.');
  if (!Number.isFinite(sentAt.getTime())) throw new Error('A valid mail timestamp is required.');
  const locale = requireLocale(record.locale);
  const catalog = locale === 'sw' ? sw : en;
  const copyrightText = catalog.common.copyright.replace('{year}', String(sentAt.getUTCFullYear()));
  let html: string;
  let subject: string;
  if (record.kind === 'proof-code') {
    if (!code || !/^\d{6}$/.test(code) || !record.expiresAt || record.expiresAt <= sentAt) throw new Error('A current proof code is required.');
    const time = new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      timeZone: 'UTC', timeZoneName: 'short',
    }).format(record.expiresAt);
    const content: EmailVerificationCodeContent = { ...catalog.common, ...catalog.code,
      details: [], expiry: catalog.code.expiry.replace('{time}', time) };
    subject = content.subject;
    html = await render(<GuidingThreadEmail locale={locale} content={content}
      verificationCode={code} copyrightText={copyrightText} />);
  } else {
    if (!['received', 'staff-reply', 'resolved'].includes(record.kind)) throw new Error('Unsupported mail purpose.');
    const origin = canonicalOrigin(record.origin);
    const ticketId = requireUuid(record.ticketId ?? '');
    const path = record.requesterUserId ? `/${locale}/account/support/${ticketId}` : `/${locale}/support/${ticketId}`;
    const content: EmailContent = { ...catalog.common, ...catalog[record.kind], details: [] };
    subject = content.subject;
    html = await render(<GuidingThreadEmail locale={locale} content={content}
      actionUrl={new URL(path, origin).href} copyrightText={copyrightText} />);
  }
  return { subject, html, text: toPlainText(html, { wordwrap: false }) };
}

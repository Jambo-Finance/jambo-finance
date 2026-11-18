import { render, toPlainText } from 'react-email';
import { GuidingThreadEmail } from './components/guiding-thread-email.js';
import type { EmailContent, EmailVerificationCodeContent, RenderedEmail } from './types.js';
import type { CaseStaffNoticeKind, DeliveryRecord, MailLocale, StaffNoticeKind } from './contracts.js';
import { canonicalOrigin, requireLocale, requireUuid } from './config.js';
import en from './message-catalogs/general-support/en.json' with { type: 'json' };
import sw from './message-catalogs/general-support/sw.json' with { type: 'json' };
import caseSupportEn from './message-catalogs/case-support/en.json' with { type: 'json' };
import caseSupportSw from './message-catalogs/case-support/sw.json' with { type: 'json' };

export async function renderDeliveryEmail(record: DeliveryRecord, sentAt: Date, code?: string): Promise<RenderedEmail> {
  if (record.kind === 'case-reply') throw new Error('Case reply rendering requires its authenticated snapshot.');
  if (record.kind === 'support-queue' || record.kind === 'case-support-queue') throw new Error('Queue notices require the dedicated renderer.');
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

/** Opening this Staff Workspace link has no effect on the ticket assignment. */
export async function renderGeneralSupportQueueNotice(input: Readonly<{
  locale: MailLocale;
  origin: string;
  sentAt: Date;
  ticketId: string;
}>): Promise<RenderedEmail> {
  const locale = requireLocale(input.locale);
  const origin = canonicalOrigin(input.origin);
  if (!Number.isFinite(input.sentAt.getTime())) throw new Error('A valid mail timestamp is required.');
  const ticketId = requireUuid(input.ticketId).toLowerCase();
  const [, , version, variant] = ticketId.split('-');
  if (!version.startsWith('4') || !/^[89ab]/.test(variant)) throw new Error('Invalid support ticket identifier.');
  const catalog = locale === 'sw' ? sw : en;
  return renderQueueNotice(locale, catalog.queueNotice, ticketId,
    new URL(`/${locale}/staff/work/general-support/${ticketId}`, origin).href, input.sentAt);
}

export async function renderCaseSupportQueueNotice(input: Readonly<{
  locale: MailLocale; origin: string; sentAt: Date; taxFilingCaseId: string;
}>): Promise<RenderedEmail> {
  const locale = requireLocale(input.locale), origin = canonicalOrigin(input.origin);
  if (!Number.isFinite(input.sentAt.getTime())) throw new Error('A valid mail timestamp is required.');
  const caseId = requireUuid(input.taxFilingCaseId).toLowerCase();
  const [, , version, variant] = caseId.split('-');
  if (!version.startsWith('4') || !/^[89ab]/.test(variant)) throw new Error('Invalid tax filing case identifier.');
  return renderQueueNotice(locale, locale === 'sw' ? caseSupportSw : caseSupportEn, caseId,
    new URL(`/${locale}/staff/work/conversations/${caseId}`, origin).href, input.sentAt);
}

async function renderQueueNotice(locale: MailLocale, notice: Omit<typeof caseSupportEn, 'staffNotices'>,
  reference: string, actionUrl: string, sentAt: Date): Promise<RenderedEmail> {
  const catalog = locale === 'sw' ? sw : en;
  const { referenceLabel, ...copy } = notice;
  const content: EmailContent = {
    ...copy,
    fallback: catalog.common.fallback,
    copyright: catalog.common.copyright,
    details: [{ label: referenceLabel, value: reference }],
  };
  const copyrightText = content.copyright.replace('{year}', String(sentAt.getUTCFullYear()));
  const html = await render(<GuidingThreadEmail locale={locale} content={content}
    actionUrl={actionUrl} copyrightText={copyrightText} />);
  const text = toPlainText(html, {
    wordwrap: false,
    selectors: [
      { selector: 'h1', format: 'heading', options: { uppercase: false } },
      { selector: 'a.mail-action', format: 'anchor', options: { ignoreHref: true } },
    ],
  });
  return { subject: content.subject, html, text };
}

export async function renderGeneralSupportStaffNotice(input: Readonly<{
  kind: StaffNoticeKind; locale: MailLocale; origin: string; ticketId: string; sentAt: Date;
}>): Promise<RenderedEmail> {
  const locale = requireLocale(input.locale);
  const origin = canonicalOrigin(input.origin), ticketId = requireUuid(input.ticketId);
  if (!Number.isFinite(input.sentAt.getTime())) throw new Error('A valid mail timestamp is required.');
  const catalog = locale === 'sw' ? sw : en;
  if (!Object.hasOwn(catalog.staffNotices, input.kind)) throw new Error('Unsupported Staff notification.');
  const subject = catalog.staffNotices[input.kind];
  const { preheader, category, advisory, footer, cta } = catalog.queueNotice;
  const content: EmailContent = { subject, heading: subject, intro: preheader, preheader, category, advisory, footer, cta,
    fallback: catalog.common.fallback, copyright: catalog.common.copyright, details: [] };
  const actionUrl = new URL(`/${locale}/staff/work/general-support/${ticketId}`, origin).href;
  const copyrightText = content.copyright.replace('{year}', String(input.sentAt.getUTCFullYear()));
  const html = await render(<GuidingThreadEmail locale={locale} content={content} actionUrl={actionUrl} copyrightText={copyrightText} />);
  return { subject, html, text: toPlainText(html, { wordwrap: false }) };
}

/** A generic alert links to the protected conversation without copying its contents. */
export async function renderCaseStaffNotice(input: Readonly<{
  kind: CaseStaffNoticeKind; locale: MailLocale; origin: string; taxFilingCaseId: string; sentAt: Date;
}>): Promise<RenderedEmail> {
  const locale = requireLocale(input.locale), origin = canonicalOrigin(input.origin);
  const caseId = requireUuid(input.taxFilingCaseId).toLowerCase();
  if (!Number.isFinite(input.sentAt.getTime())) throw new Error('A valid mail timestamp is required.');
  const catalog = locale === 'sw' ? caseSupportSw : caseSupportEn;
  if (!Object.hasOwn(catalog.staffNotices, input.kind)) throw new Error('Unsupported Case Staff notification.');
  const { subject, intro } = catalog.staffNotices[input.kind];
  const common = locale === 'sw' ? sw.common : en.common;
  const content: EmailContent = { subject, heading: subject, intro, preheader: intro,
    category: catalog.category, advisory: catalog.advisory, footer: catalog.footer, cta: catalog.cta,
    fallback: common.fallback, copyright: common.copyright, details: [] };
  const actionUrl = new URL(`/${locale}/staff/work/conversations/${caseId}`, origin).href;
  const copyrightText = common.copyright.replace('{year}', String(input.sentAt.getUTCFullYear()));
  const html = await render(<GuidingThreadEmail locale={locale} content={content} actionUrl={actionUrl} copyrightText={copyrightText} />);
  return { subject, html, text: toPlainText(html, { wordwrap: false }) };
}

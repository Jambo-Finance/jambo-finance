import { render, toPlainText } from 'react-email';
import { GuidingThreadEmail } from './components/guiding-thread-email.js';
import { isCasePostSendTemplateId, type CasePostSendNoticeInput, type CasePostSendTemplateId,
  type EmailContent, type EmailVerificationCodeContent, type PracticeSigningRequestRenderInput, type RenderedEmail } from './types.js';
import type { CaseStaffNoticeKind, DeliveryRecord, MailLocale, StaffNoticeKind } from './contracts.js';
import { canonicalOrigin, requireLocale, requireUuid } from './config.js';
import en from './message-catalogs/general-support/en.json' with { type: 'json' };
import sw from './message-catalogs/general-support/sw.json' with { type: 'json' };
import caseSupportEn from './message-catalogs/case-support/en.json' with { type: 'json' };
import caseSupportSw from './message-catalogs/case-support/sw.json' with { type: 'json' };
import reviewReadyEn from './message-catalogs/post-send/review-ready/en.json' with { type: 'json' };
import reviewReadySw from './message-catalogs/post-send/review-ready/sw.json' with { type: 'json' };
import documentRequestEn from './message-catalogs/post-send/document-request/en.json' with { type: 'json' };
import documentRequestSw from './message-catalogs/post-send/document-request/sw.json' with { type: 'json' };
import replacementNeededEn from './message-catalogs/post-send/replacement-needed/en.json' with { type: 'json' };
import replacementNeededSw from './message-catalogs/post-send/replacement-needed/sw.json' with { type: 'json' };
import signatureRequestEn from './message-catalogs/post-send/signature-request/en.json' with { type: 'json' };
import signatureRequestSw from './message-catalogs/post-send/signature-request/sw.json' with { type: 'json' };
import filingUpdateEn from './message-catalogs/post-send/filing-update/en.json' with { type: 'json' };
import filingUpdateSw from './message-catalogs/post-send/filing-update/sw.json' with { type: 'json' };
import practiceSigningRequestEn from './message-catalogs/practice-signing-request/en.json' with { type: 'json' };
import practiceSigningRequestSw from './message-catalogs/practice-signing-request/sw.json' with { type: 'json' };

const casePostSendMessages = {
  'review-ready': { en: reviewReadyEn, sw: reviewReadySw },
  'document-request': { en: documentRequestEn, sw: documentRequestSw },
  'replacement-needed': { en: replacementNeededEn, sw: replacementNeededSw },
  'signature-request': { en: signatureRequestEn, sw: signatureRequestSw },
  'filing-update': { en: filingUpdateEn, sw: filingUpdateSw },
};

/** Generic copy contains no explanation, figures, signer details or document names. */
export function getCasePostSendNoticeContent(
  kind: CasePostSendTemplateId, locale: MailLocale, caseReference: string,
): EmailContent {
  if (!isCasePostSendTemplateId(kind)) throw new Error('Unsupported post-Send notice.');
  requireLocale(locale);
  const reference = requireUuid(caseReference).toLowerCase();
  const [, , version, variant] = reference.split('-');
  if (reference.length !== 36 || !version.startsWith('4') || !/^[89ab]/.test(variant)) throw new Error('Invalid tax filing case identifier.');
  const { referenceLabel, ...copy } = casePostSendMessages[kind][locale];
  const common = (locale === 'sw' ? sw : en).common;
  return { ...copy, fallback: common.fallback, copyright: common.copyright,
    details: [{ label: referenceLabel, value: reference }] };
}

/** The owning service must first resolve the event, current version, request and recipient.
 * A validated URL grants no access; native sign-in and Case authorization still apply.
 * Opening the link never approves, signs or files a return. */
export async function renderCasePostSendNotice(input: CasePostSendNoticeInput): Promise<RenderedEmail> {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['kind', 'locale', 'taxFilingCaseId', 'origin', 'actionUrl', 'sentAt', 'replacementRequestId', 'fileRequestId'].includes(key))) {
    throw new Error('Only approved post-Send notice inputs are allowed.');
  }
  const hasReplacementRequest = Object.hasOwn(input, 'replacementRequestId');
  const hasFileRequest = Object.hasOwn(input, 'fileRequestId');
  if (hasReplacementRequest && hasFileRequest) throw new Error('Only one saved request may be bound to a notice.');
  const locale = input.locale === 'sw' ? 'sw' : 'en';
  const content = getCasePostSendNoticeContent(input.kind, locale, input.taxFilingCaseId);
  const origin = canonicalOrigin(input.origin);
  if (!(input.sentAt instanceof Date) || !Number.isFinite(input.sentAt.getTime())) throw new Error('A valid mail timestamp is required.');
  const reference = content.details[0].value;
  let path = `/${locale}/dashboard/tax-filing-cases/${reference}/conversation`;
  if (hasFileRequest) {
    if (input.kind !== 'document-request') throw new Error('Only a document notice may bind a file request.');
    const requestId = requireUuid(input.fileRequestId ?? '').toLowerCase();
    const [, , version, variant] = requestId.split('-');
    if (requestId.length !== 36 || !version.startsWith('4') || !/^[89ab]/.test(variant)) {
      throw new Error('An exact saved file request is required.');
    }
    path = `/${locale}/dashboard/tax-filing-cases/${reference}/requested-files/${requestId}`;
  } else if (hasReplacementRequest) {
    if (input.kind !== 'replacement-needed') throw new Error('Only a replacement notice may bind a replacement request.');
    const requestId = requireUuid(input.replacementRequestId ?? '').toLowerCase();
    const [, , version, variant] = requestId.split('-');
    if (requestId.length !== 36 || !version.startsWith('4') || !/^[89ab]/.test(variant)) {
      throw new Error('An exact saved replacement request is required.');
    }
    path = `/${locale}/dashboard/tax-filing-cases/${reference}/intake?replacementRequestId=${requestId}`;
  }
  const expected = new URL(path, origin).href;
  if (typeof input.actionUrl !== 'string' || input.actionUrl !== expected) {
    throw new Error(hasFileRequest
      ? 'An exact configured, locale-scoped bound file request link is required.'
      : 'An exact configured, locale-scoped case conversation link or bound replacement link is required.');
  }
  const { details: _details, copyright: _copyright, fallback: _fallback, ...copy } = content;
  return renderQueueNotice(locale, { ...copy, referenceLabel: content.details[0].label },
    hasFileRequest ? null : reference, input.actionUrl, input.sentAt, input.kind === 'replacement-needed');
}

/** Capture-only presentation, never a delivery job or signer authorization. */
export async function renderPracticeSigningRequestNotice(input: PracticeSigningRequestRenderInput): Promise<RenderedEmail> {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['deliveryMode', 'locale', 'taxFilingCaseId', 'returnVersionId',
      'reviewRevision', 'protectedPath', 'origin', 'sentAt'].includes(key))) {
    throw new Error('Only approved practice confirmation render inputs are allowed.');
  }
  if (input.deliveryMode !== 'capture-only') throw new Error('Practice confirmation rendering requires capture-only delivery.');
  const locale = requireLocale(input.locale);
  const caseId = requireUuid(input.taxFilingCaseId), returnVersionId = requireUuid(input.returnVersionId);
  for (const id of [caseId, returnVersionId]) {
    const [, , version, variant] = id.split('-');
    if (id.length !== 36 || id !== id.toLowerCase() || !version.startsWith('4') || !/^[89ab]/.test(variant)) {
      throw new Error('Exact lowercase UUIDv4 practice identifiers are required.');
    }
  }
  if (!Number.isSafeInteger(input.reviewRevision) || input.reviewRevision < 1 || input.reviewRevision > 2_147_483_647) {
    throw new Error('An exact positive practice review revision is required.');
  }
  if (!(input.sentAt instanceof Date) || !Number.isFinite(input.sentAt.getTime())) throw new Error('A valid mail timestamp is required.');
  const origin = canonicalOrigin(input.origin);
  const protectedPath = `/dashboard?practiceReturn=${caseId}&returnVersionId=${returnVersionId}&reviewRevision=${input.reviewRevision}`;
  if (typeof input.protectedPath !== 'string' || input.protectedPath !== protectedPath) {
    throw new Error('The exact version-bound practice Dashboard path is required.');
  }
  const copy = locale === 'sw' ? practiceSigningRequestSw : practiceSigningRequestEn;
  const common = (locale === 'sw' ? sw : en).common;
  return renderQueueNotice(locale, { ...copy, category: copy.heading, preheader: copy.intro,
    footer: common.footer, referenceLabel: '' }, null,
    new URL(`/${locale}${protectedPath}`, origin).href, input.sentAt);
}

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
    if (record.kind !== 'received' && record.kind !== 'staff-reply'
      && record.kind !== 'resolved') throw new Error('Unsupported mail purpose.');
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
  requesterReply?: boolean;
}>): Promise<RenderedEmail> {
  const locale = requireLocale(input.locale);
  const origin = canonicalOrigin(input.origin);
  if (!Number.isFinite(input.sentAt.getTime())) throw new Error('A valid mail timestamp is required.');
  const ticketId = requireUuid(input.ticketId).toLowerCase();
  const [, , version, variant] = ticketId.split('-');
  if (!version.startsWith('4') || !/^[89ab]/.test(variant)) throw new Error('Invalid support ticket identifier.');
  const catalog = locale === 'sw' ? sw : en;
  return renderQueueNotice(locale, input.requesterReply === true ? catalog.queueReplyNotice : catalog.queueNotice, ticketId,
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
  reference: string | null, actionUrl: string, sentAt: Date, attention = false): Promise<RenderedEmail> {
  const catalog = locale === 'sw' ? sw : en;
  const { referenceLabel, ...copy } = notice;
  const content: EmailContent = {
    ...copy,
    fallback: catalog.common.fallback,
    copyright: catalog.common.copyright,
    details: reference === null ? [] : [{ label: referenceLabel, value: reference }],
  };
  const copyrightText = content.copyright.replace('{year}', String(sentAt.getUTCFullYear()));
  const html = await render(<GuidingThreadEmail locale={locale} content={content}
    actionUrl={actionUrl} copyrightText={copyrightText} attention={attention} />);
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

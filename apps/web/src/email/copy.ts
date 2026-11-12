import { createTranslator, type AbstractIntlMessages } from 'next-intl';
import verificationEnglish from '../../message-catalogs/authentication/verification-email/en.json';
import verificationSwahili from '../../message-catalogs/authentication/verification-email/sw.json';
import verifyEmailEnglish from '../../message-catalogs/emails/verify-email/en.json';
import verifyEmailSwahili from '../../message-catalogs/emails/verify-email/sw.json';
import verificationCodeEnglish from '../../message-catalogs/emails/verification-code/en.json';
import verificationCodeSwahili from '../../message-catalogs/emails/verification-code/sw.json';
import resetPasswordEnglish from '../../message-catalogs/emails/reset-password/en.json';
import resetPasswordSwahili from '../../message-catalogs/emails/reset-password/sw.json';
import securityUpdateEnglish from '../../message-catalogs/emails/security-update/en.json';
import securityUpdateSwahili from '../../message-catalogs/emails/security-update/sw.json';
import accessInvitationEnglish from '../../message-catalogs/emails/access-invitation/en.json';
import accessInvitationSwahili from '../../message-catalogs/emails/access-invitation/sw.json';
import caseReplyEnglish from '../../message-catalogs/emails/case-reply/en.json';
import caseReplySwahili from '../../message-catalogs/emails/case-reply/sw.json';
import documentRequestEnglish from '../../message-catalogs/emails/document-request/en.json';
import documentRequestSwahili from '../../message-catalogs/emails/document-request/sw.json';
import documentReceivedEnglish from '../../message-catalogs/emails/document-received/en.json';
import documentReceivedSwahili from '../../message-catalogs/emails/document-received/sw.json';
import replacementNeededEnglish from '../../message-catalogs/emails/replacement-needed/en.json';
import replacementNeededSwahili from '../../message-catalogs/emails/replacement-needed/sw.json';
import reviewReadyEnglish from '../../message-catalogs/emails/review-ready/en.json';
import reviewReadySwahili from '../../message-catalogs/emails/review-ready/sw.json';
import signatureRequestEnglish from '../../message-catalogs/emails/signature-request/en.json';
import signatureRequestSwahili from '../../message-catalogs/emails/signature-request/sw.json';
import filingUpdateEnglish from '../../message-catalogs/emails/filing-update/en.json';
import filingUpdateSwahili from '../../message-catalogs/emails/filing-update/sw.json';
import operationsAlertEnglish from '../../message-catalogs/emails/operations-alert/en.json';
import operationsAlertSwahili from '../../message-catalogs/emails/operations-alert/sw.json';
import sharedEnglish from '../../message-catalogs/emails/shared/en.json';
import sharedSwahili from '../../message-catalogs/emails/shared/sw.json';
import type {
  EmailContent,
  EmailLocale,
  EmailTemplateData,
  EmailTemplateId,
  EmailVerificationCodeContent,
} from './types';

const messages = {
  'verify-email': { en: verifyEmailEnglish, sw: verifyEmailSwahili },
  'reset-password': { en: resetPasswordEnglish, sw: resetPasswordSwahili },
  'security-update': { en: securityUpdateEnglish, sw: securityUpdateSwahili },
  'access-invitation': { en: accessInvitationEnglish, sw: accessInvitationSwahili },
  'case-reply': { en: caseReplyEnglish, sw: caseReplySwahili },
  'document-request': { en: documentRequestEnglish, sw: documentRequestSwahili },
  'document-received': { en: documentReceivedEnglish, sw: documentReceivedSwahili },
  'replacement-needed': { en: replacementNeededEnglish, sw: replacementNeededSwahili },
  'review-ready': { en: reviewReadyEnglish, sw: reviewReadySwahili },
  'signature-request': { en: signatureRequestEnglish, sw: signatureRequestSwahili },
  'filing-update': { en: filingUpdateEnglish, sw: filingUpdateSwahili },
  'operations-alert': { en: operationsAlertEnglish, sw: operationsAlertSwahili },
} satisfies Record<EmailTemplateId, Record<EmailLocale, AbstractIntlMessages>>;

const sharedMessages = { en: sharedEnglish, sw: sharedSwahili };
const verificationMessages = { en: verificationEnglish, sw: verificationSwahili };
const verificationCodeMessages = { en: verificationCodeEnglish, sw: verificationCodeSwahili };

type EmailCatalog = {
  subject?: string;
  preheader: string;
  category: string;
  heading: string;
  intro?: string;
  cta: string;
  advisory?: string;
  footer?: string;
  message?: string;
  details?: Record<string, { label: string; value: string }>;
};
type EmailCatalogTextKey = Exclude<keyof EmailCatalog, 'details'>;

const detailKeys = {
  'verify-email': [],
  'reset-password': [],
  'security-update': ['change'],
  'access-invitation': ['invitation', 'access'],
  'case-reply': ['case', 'sender', 'role'],
  'document-request': ['case', 'requester', 'item'],
  'document-received': ['case', 'item', 'status'],
  'replacement-needed': ['case', 'item', 'reason'],
  'review-ready': ['case', 'return', 'nextStep'],
  'signature-request': ['case', 'return', 'nextStep'],
  'filing-update': ['case', 'jurisdiction', 'status'],
  'operations-alert': ['event', 'owner', 'status'],
} as const satisfies Record<EmailTemplateId, readonly string[]>;

const requiredData = {
  'verify-email': [],
  'reset-password': [],
  'security-update': [],
  'access-invitation': [],
  'case-reply': ['caseReference', 'senderName', 'senderRole', 'message'],
  'document-request': ['caseReference', 'requesterName', 'message'],
  'document-received': ['caseReference', 'itemName'],
  'replacement-needed': ['caseReference', 'itemName', 'message'],
  'review-ready': ['caseReference'],
  'signature-request': ['caseReference'],
  'filing-update': ['caseReference'],
  'operations-alert': [],
} as const satisfies Record<EmailTemplateId, readonly string[]>;

function translator<Catalog extends AbstractIntlMessages>(locale: EmailLocale, catalog: Catalog) {
  return createTranslator({
    locale,
    messages: catalog,
    // Missing or malformed copy must fail an export, rather than emit its key.
    onError(error) { throw error; },
  });
}

function translateCopyField(
  locale: EmailLocale,
  catalog: EmailCatalog,
  key: EmailCatalogTextKey,
  values?: Record<string, string>,
) {
  const text = catalog[key];
  if (typeof text !== 'string') throw new Error(`Email catalog requires ${key}.`);
  // A stable scalar key keeps next-intl's checked key inference intact across
  // family catalogs whose optional fields and detail rows intentionally differ.
  return translator(locale, { text })('text', values);
}

function dataValues(template: EmailTemplateId, data: unknown) {
  const input = data === undefined ? {} : data;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Email template data must be an object.');
  }
  const values: Record<string, string> = {};
  for (const key of requiredData[template]) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
      throw new TypeError(`Email template requires a nonempty ${key}.`);
    }
    if (key !== 'message' && (value.includes('\r') || value.includes('\n'))) {
      throw new TypeError(`Email template ${key} must be one line.`);
    }
    values[key] = value;
  }
  return values;
}

function verificationContent(locale: EmailLocale) {
  const translate = translator(locale, verificationMessages[locale]);
  const body = verificationMessages[locale].body.split('{verificationUrl}');
  if (body.length !== 2 || !body[0].endsWith('\n\n') || !body[1].startsWith('\n\n')) {
    throw new Error('Verification body must retain its owned URL paragraph contract.');
  }
  return {
    subject: translate('subject'),
    intro: body[0].slice(0, -2),
    advisory: body[1].slice(2),
  };
}

/** Signup email proof only; no account/session permission is inferred from this copy. */
export function getEmailVerificationCodeContent(locale: EmailLocale): EmailVerificationCodeContent {
  if (locale !== 'en' && locale !== 'sw') throw new RangeError('Unknown email locale.');
  const translate = translator(locale, verificationCodeMessages[locale]);
  const shared = translator(locale, sharedMessages[locale]);
  const copyright: unknown = shared.raw('copyright');
  if (typeof copyright !== 'string') throw new Error('Email copyright must be text.');
  return {
    subject: translate('subject'),
    preheader: translate('preheader'),
    category: translate('category'),
    heading: translate('heading'),
    intro: translate('intro'),
    codeLabel: translate('codeLabel'),
    // Keep this presentation duration aligned with the native five-minute policy.
    expiry: translate('expiry', { minutes: 5 }),
    advisory: translate('advisory'),
    footer: shared('accountFooter'),
    copyright,
    details: [],
  };
}

/**
 * Assemble already-localized copy without request cookies, account defaults or
 * sending. Callers supply the recipient locale and current authorized data;
 * their access, trigger and delivery decisions remain outside this renderer.
 */
export function getEmailContent<T extends EmailTemplateId>(
  template: T,
  locale: EmailLocale,
  ...args: EmailTemplateData[T] extends undefined
    ? [data?: undefined]
    : [data: EmailTemplateData[T]]
): EmailContent {
  if (!Object.hasOwn(messages, template)) throw new RangeError('Unknown email template.');
  if (locale !== 'en' && locale !== 'sw') throw new RangeError('Unknown email locale.');

  const values = dataValues(template, args[0]);
  const catalog: EmailCatalog = messages[template][locale];
  const translate = (key: EmailCatalogTextKey, data?: Record<string, string>) =>
    translateCopyField(locale, catalog, key, data);
  const shared = translator(locale, sharedMessages[locale]);
  const verification = template === 'verify-email' ? verificationContent(locale) : undefined;
  const accountTemplate = ['verify-email', 'reset-password', 'security-update', 'access-invitation'].includes(template);
  const footer = template === 'case-reply' || template === 'operations-alert'
    ? translate('footer')
    : shared(accountTemplate ? 'accountFooter' : 'caseFooter');
  const hasMessage = ['case-reply', 'document-request', 'replacement-needed'].includes(template);
  const copyright: unknown = shared.raw('copyright');
  if (typeof copyright !== 'string') throw new Error('Email copyright must be text.');

  return {
    subject: verification?.subject ?? translate('subject', values),
    preheader: translate('preheader', values),
    category: translate('category'),
    heading: translate('heading'),
    intro: verification?.intro ?? translate('intro', values),
    cta: translate('cta'),
    advisory: verification?.advisory ?? translate('advisory'),
    footer,
    fallback: shared('fallback'),
    // The renderer resolves this single placeholder using its explicit sentAt.
    copyright,
    details: detailKeys[template].map(key => {
      const detail = catalog.details?.[key];
      if (!detail) throw new Error(`Email catalog requires detail ${key}.`);
      const row = translator(locale, detail);
      return { label: row('label'), value: row('value', values) };
    }),
    ...(hasMessage ? { message: translate('message', values) } : {}),
  };
}

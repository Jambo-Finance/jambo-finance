export const emailTemplateIds = [
  'verify-email',
  'reset-password',
  'security-update',
  'access-invitation',
  'case-reply',
  'document-request',
  'document-received',
  'replacement-needed',
  'review-ready',
  'signature-request',
  'filing-update',
  'operations-alert',
] as const;

export type EmailTemplateId = (typeof emailTemplateIds)[number];
export type EmailLocale = 'en' | 'sw';

/** Localized copy with caller-resolved data; the renderer resolves only {year}. */
export type EmailContent = Readonly<{
  subject: string;
  preheader: string;
  category: string;
  heading: string;
  intro: string;
  details: readonly Readonly<{ label: string; value: string }>[];
  cta: string;
  advisory: string;
  footer: string;
  copyright: string;
  fallback: string;
  message?: string;
}>;

export type EmailTemplateData = {
  'verify-email': undefined;
  'reset-password': undefined;
  'security-update': undefined;
  'access-invitation': undefined;
  'case-reply': {
    caseReference: string;
    senderName: string;
    senderRole: string;
    message: string;
  };
  'document-request': {
    caseReference: string;
    requesterName: string;
    message: string;
  };
  'document-received': { caseReference: string; itemName: string };
  'replacement-needed': {
    caseReference: string;
    itemName: string;
    message: string;
  };
  'review-ready': { caseReference: string };
  'signature-request': { caseReference: string };
  'filing-update': { caseReference: string };
  'operations-alert': undefined;
};

export type EmailTemplateProps = Readonly<{
  locale: EmailLocale;
  content: EmailContent;
  actionUrl: string;
  copyrightText: string;
}>;

export type RenderEmailInput = Readonly<{
  template: EmailTemplateId;
  locale: EmailLocale;
  content: EmailContent;
  actionUrl: string;
  sentAt: Date;
}>;

export type RenderedEmail = Readonly<{
  subject: string;
  html: string;
  text: string;
}>;

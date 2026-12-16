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

/** Existing Client notices; a renderer does not enable their domain events. */
export const casePostSendTemplateIds = [
  'review-ready', 'document-request', 'replacement-needed', 'signature-request', 'filing-update',
] as const;
export type CasePostSendTemplateId = (typeof casePostSendTemplateIds)[number];
export function isCasePostSendTemplateId(value: unknown): value is CasePostSendTemplateId {
  return (casePostSendTemplateIds as readonly unknown[]).includes(value);
}
export type CasePostSendNoticeInput = Readonly<{
  kind: CasePostSendTemplateId;
  locale?: unknown;
  taxFilingCaseId: string;
  origin: string;
  actionUrl: string;
  sentAt: Date;
  /** Exact saved request binding for replacement-needed; never an access token. */
  replacementRequestId?: string;
  /** Exact saved request binding for document-request; never an access token. */
  fileRequestId?: string;
}>;

/** Rendering inputs only; the owning Identity service supplies current admission. */
export type PracticeSigningRequestRenderInput = Readonly<{
  deliveryMode: 'capture-only';
  locale: EmailLocale;
  taxFilingCaseId: string;
  returnVersionId: string;
  reviewRevision: number;
  protectedPath: string;
  origin: string;
  sentAt: Date;
}>;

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

/** Code emails share the paper shell without pretending there is a link action. */
export type EmailVerificationCodeContent = Readonly<Omit<EmailContent, 'cta' | 'fallback'> & {
  codeLabel: string;
  expiry: string;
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
  'document-request': { caseReference: string };
  'document-received': { caseReference: string; itemName: string };
  'replacement-needed': { caseReference: string };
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

export type EmailVerificationCodeTemplateProps = Readonly<{
  locale: EmailLocale;
  content: EmailVerificationCodeContent;
  verificationCode: string;
  copyrightText: string;
}>;

type EmailRenderContext = Readonly<{
  locale: EmailLocale;
  sentAt: Date;
}>;

export type RenderLinkEmailInput = EmailRenderContext & Readonly<{
  template: EmailTemplateId;
  content: EmailContent;
  actionUrl: string;
  verificationCode?: never;
}>;

export type RenderVerificationCodeEmailInput = EmailRenderContext & Readonly<{
  template: 'verify-email';
  content: EmailVerificationCodeContent;
  verificationCode: string;
  actionUrl?: never;
}>;

export type RenderEmailInput = RenderLinkEmailInput | RenderVerificationCodeEmailInput;

export type RenderedEmail = Readonly<{
  subject: string;
  html: string;
  text: string;
}>;

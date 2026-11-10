import { render, toPlainText } from 'react-email';
import { emailTemplates, VerifyEmailCode } from './templates';
import { emailTemplateIds, type EmailContent, type EmailVerificationCodeContent,
  type RenderEmailInput, type RenderedEmail, type RenderVerificationCodeEmailInput } from './types';

const copyFields = [
  'subject', 'preheader', 'category', 'heading', 'intro',
  'advisory', 'footer', 'copyright',
] as const;

// The maintained converter supplies this builder to custom formatters. Describe
// only the public methods used to preserve the caller's complete message.
type PlainTextBlockBuilder = {
  openBlock(options: { leadingLineBreaks: number }): void;
  addLiteral(value: string): void;
  closeBlock(options: { trailingLineBreaks: number }): void;
};

function requireTextFields(content: object, fields: readonly string[]): void {
  const values = content as Record<string, unknown>;
  if (fields.some(field => {
    const value = values[field];
    return typeof value !== 'string' || value.trim() === '';
  })) {
    throw new Error('Complete localized email content is required.');
  }
}

function validateContent(content: EmailContent | EmailVerificationCodeContent): void {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new Error('Complete localized email content is required.');
  }
  requireTextFields(content, copyFields);
  if (Array.from(content.subject).some(character => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  })) {
    throw new Error('Email subject must not contain header control characters.');
  }
  if (!Array.isArray(content.details) || content.details.some(detail => !detail
    || typeof detail !== 'object' || typeof detail.label !== 'string' || typeof detail.value !== 'string')) {
    throw new Error('Email details must contain text label/value pairs.');
  }
  if (content.message !== undefined && typeof content.message !== 'string') {
    throw new Error('Email messages must be plain text.');
  }
  if ((content.copyright.match(/\{year\}/g) ?? []).length !== 1) {
    throw new Error('Email copyright must contain exactly one {year} placeholder.');
  }
}

function isVerificationCodeEmail(input: RenderEmailInput): input is RenderVerificationCodeEmailInput {
  return Object.hasOwn(input, 'verificationCode');
}

function validateActionUrl(value: string): void {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)
    || Array.from(value).some(character => {
      const code = character.charCodeAt(0);
      return code <= 32 || (code >= 127 && code <= 159) || character === '\\';
    })) {
    throw new Error('An absolute HTTPS or explicit local-loopback email action URL without controls or credentials is required.');
  }
  let parsed: URL;
  try { parsed = new URL(value); } catch {
    throw new Error('An absolute HTTPS or explicit local-loopback email action URL without controls or credentials is required.');
  }
  const localHttp = parsed.protocol === 'http:'
    && ['localhost', '127.0.0.1'].includes(parsed.hostname)
    && parsed.port !== '' && Number(parsed.port) > 0;
  if ((parsed.protocol !== 'https:' && !localHttp) || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error('An absolute HTTPS or explicit local-loopback email action URL without controls or credentials is required.');
  }
}

/** Rendering is pure delivery preparation: no transport, request or credentials. */
export async function renderEmail(input: RenderEmailInput): Promise<RenderedEmail> {
  const { template, locale, content, sentAt } = input;
  if (!(emailTemplateIds as readonly unknown[]).includes(template)) {
    throw new Error('Unsupported email template.');
  }
  if (locale !== 'en' && locale !== 'sw') throw new Error('Unsupported email locale.');
  if (!(sentAt instanceof Date) || !Number.isFinite(sentAt.getTime())) {
    throw new Error('A valid render/send timestamp is required.');
  }
  validateContent(content);
  if (isVerificationCodeEmail(input)) {
    if (template !== 'verify-email' || Object.hasOwn(input, 'actionUrl')) {
      throw new Error('Email verification codes must not include an action URL or another template.');
    }
    if (typeof input.verificationCode !== 'string' || !/^[0-9]{6}$/.test(input.verificationCode)) {
      throw new Error('Email verification requires exactly six numeric digits.');
    }
    requireTextFields(content, ['codeLabel', 'expiry']);
  } else {
    validateActionUrl(input.actionUrl);
    requireTextFields(content, ['cta', 'fallback']);
  }
  if (['case-reply', 'document-request', 'replacement-needed'].includes(template)
    && (typeof content.message !== 'string' || content.message.trim() === '')) {
    throw new Error('This template requires the complete public message.');
  }

  const copyrightText = content.copyright.replace('{year}', String(sentAt.getUTCFullYear()));
  const Template = emailTemplates[template];
  const html = await render(isVerificationCodeEmail(input)
    ? <VerifyEmailCode locale={locale} content={input.content}
      verificationCode={input.verificationCode} copyrightText={copyrightText} />
    : <Template locale={locale} content={input.content}
      actionUrl={input.actionUrl} copyrightText={copyrightText} />);
  const text = toPlainText(html, {
    wordwrap: false,
    selectors: [
      { selector: 'h1', format: 'heading', options: { uppercase: false } },
      { selector: 'a.mail-action', format: 'anchor', options: { ignoreHref: true } },
      { selector: '.mail-verification-code', format: 'verificationCode' },
      { selector: '.mail-message-body', format: 'completeMessage' },
    ],
    formatters: {
      verificationCode(_element: unknown, _walk: unknown, builder: PlainTextBlockBuilder) {
        builder.openBlock({ leadingLineBreaks: 2 });
        builder.addLiteral(isVerificationCodeEmail(input) ? input.verificationCode : '');
        builder.closeBlock({ trailingLineBreaks: 2 });
      },
      completeMessage(_element: unknown, _walk: unknown, builder: PlainTextBlockBuilder) {
        builder.openBlock({ leadingLineBreaks: 2 });
        builder.addLiteral(content.message ?? '');
        builder.closeBlock({ trailingLineBreaks: 2 });
      },
    },
  });
  return { subject: content.subject, html, text };
}

import { GuidingThreadEmail } from '../components/guiding-thread-email';
import type { EmailTemplateId, EmailTemplateProps, EmailVerificationCodeTemplateProps } from '../types';

export function VerifyEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function VerifyEmailCode(props: EmailVerificationCodeTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function ResetPasswordEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function SecurityUpdateEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function AccessInvitationEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function CaseReplyEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function DocumentRequestEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function DocumentReceivedEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function ReplacementNeededEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} attention />;
}

export function ReviewReadyEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function SignatureRequestEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function FilingUpdateEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} />;
}

export function OperationsAlertEmail(props: EmailTemplateProps) {
  return <GuidingThreadEmail {...props} attention />;
}

/** Selecting a renderer does not enable a notification trigger. */
export const emailTemplates = {
  'verify-email': VerifyEmail,
  'reset-password': ResetPasswordEmail,
  'security-update': SecurityUpdateEmail,
  'access-invitation': AccessInvitationEmail,
  'case-reply': CaseReplyEmail,
  'document-request': DocumentRequestEmail,
  'document-received': DocumentReceivedEmail,
  'replacement-needed': ReplacementNeededEmail,
  'review-ready': ReviewReadyEmail,
  'signature-request': SignatureRequestEmail,
  'filing-update': FilingUpdateEmail,
  'operations-alert': OperationsAlertEmail,
} satisfies Record<EmailTemplateId, (props: EmailTemplateProps) => React.JSX.Element>;

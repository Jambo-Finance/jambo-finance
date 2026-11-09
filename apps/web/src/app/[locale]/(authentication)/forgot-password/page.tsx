import { getPasswordResetMetadata, renderPasswordResetPage } from '@/features/authentication/password-reset-pages';
import type { Locale } from '@/localization/routing';

type PageProps = { params: Promise<{ locale: Locale }> };

export async function generateMetadata({ params }: PageProps) {
  return getPasswordResetMetadata('forgot-password', params);
}

export default function ForgotPasswordPage({ params }: PageProps) {
  return renderPasswordResetPage('forgot-password', params);
}

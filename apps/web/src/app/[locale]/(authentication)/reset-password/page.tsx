import { getPasswordResetMetadata, renderPasswordResetPage } from '@/features/authentication/password-reset-pages';
import type { PasswordResetParameters } from '@/features/authentication/password-reset-state';
import type { Locale } from '@/localization/routing';

type PageProps = {
  params: Promise<{ locale: Locale }>;
  searchParams: Promise<PasswordResetParameters>;
};

export async function generateMetadata({ params }: PageProps) {
  return getPasswordResetMetadata('reset-password', params);
}

export default function ResetPasswordPage({ params, searchParams }: PageProps) {
  return renderPasswordResetPage('reset-password', params, searchParams);
}

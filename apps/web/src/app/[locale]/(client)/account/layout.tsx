import type { ReactNode } from 'react';
import type { Metadata } from 'next';
import { requireOnboardingOrigin } from '@/features/authentication/page-origin';
import { getAuthenticationMessages } from '@/features/authentication/messages';
import { ClientAccountProvider } from '@/features/client-account/context';
import { ClientAccountFrame } from '@/features/client-account/frame';
import { clientAccountPageSettings } from '@/features/client-account/page-settings';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { labels } = await clientAccountPageSettings(params);
  return { ...labels.Metadata, robots: { index: false, follow: false } };
}

export default async function AccountLayout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const [origin, settings] = await Promise.all([requireOnboardingOrigin(), clientAccountPageSettings(params)]);
  const authenticationMessages = await getAuthenticationMessages(settings.locale);
  return <ClientAccountProvider origin={origin} {...settings} authenticationMessages={authenticationMessages}>
    <ClientAccountFrame>{children}</ClientAccountFrame>
  </ClientAccountProvider>;
}

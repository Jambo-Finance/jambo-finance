import type { ReactNode } from 'react';
import { requireOnboardingOrigin } from '@/features/authentication/page-origin';
import { getAuthenticationMessages } from '@/features/authentication/messages';
import { ClientAccountProvider } from '@/features/client-account/context';
import { ClientAccountFrame } from '@/features/client-account/frame';
import { clientAccountPageSettings } from '@/features/client-account/page-settings';

export default async function ClientLayout({ children, params }: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const [origin, settings] = await Promise.all([requireOnboardingOrigin(), clientAccountPageSettings(params)]);
  const authenticationMessages = await getAuthenticationMessages(settings.locale);
  return <ClientAccountProvider origin={origin} {...settings} authenticationMessages={authenticationMessages}>
    <ClientAccountFrame intakePresentation={process.env.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED === 'true' ? 'questions-only' : undefined}>
      {children}
    </ClientAccountFrame>
  </ClientAccountProvider>;
}

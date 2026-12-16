import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { requireOnboardingOrigin } from '@/features/authentication/page-origin';
import { getAuthenticationMessages } from '@/features/authentication/messages';
import { AuthenticationHeader } from '@/features/authentication/header';
import { AuthenticationLayout } from '@/features/authentication/layout';
import { StaffInvitation } from '@/features/staff-workspace/invitation';
import { workspacePageSettings } from '@/features/staff-workspace/page-settings';
import { readStaffInvitationStart } from '@/server/staff-workspace/services';
import '@/features/authentication/screens.css';
import '@/features/staff-workspace/workspace.css';

type Props = { params: Promise<{ locale: string }>; searchParams: Promise<{ token?: string | string[]; error?: string | string[] }> };
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { labels } = await workspacePageSettings(params);
  return { title: labels.acceptance.title, robots: { index: false, follow: false }, referrer: 'no-referrer' };
}
export default async function StaffInvitationPage({ params, searchParams }: Props) {
  const [origin, settings, query] = await Promise.all([requireOnboardingOrigin(), workspacePageSettings(params), searchParams]);
  const { locale, labels, navigationLabels } = settings;
  const token = typeof query.token === 'string' && query.token.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(query.token) ? query.token : null;
  const verificationError = query.error === undefined ? undefined : query.error === 'TOKEN_EXPIRED' ? 'expiredLink' : 'invalidLink';
  const [messages, shared, invitationStart] = await Promise.all([
    getAuthenticationMessages(locale),
    getTranslations({ locale, namespace: 'Authentication' }),
    token ? readStaffInvitationStart(token).catch(() => ({ state: 'check-failed' as const })) : null,
  ]);
  const activeToken = invitationStart?.state === 'pending' || invitationStart?.state === 'accepted' ? token : null;
  return <AuthenticationLayout header={<AuthenticationHeader locale={locale} labels={navigationLabels} />}
    introductionHeading={labels.title} introductionDescription={activeToken ? labels.acceptance.recipientEmail : null}
    skipToContentLabel={shared('skipToContent')} contentLabel={labels.acceptance.title}>
    <StaffInvitation key={`${origin}:${locale}:${activeToken ?? invitationStart?.state ?? 'unavailable'}:${verificationError ?? ''}`}
      token={activeToken} locale={locale} origin={origin} labels={labels} messages={messages}
      initialScreen={invitationStart?.state === 'pending' ? invitationStart.screen : 'sign-in'}
      emailDefault={invitationStart?.state === 'pending' ? invitationStart.email : undefined}
      entryCheckFailed={invitationStart?.state === 'check-failed'} verificationError={verificationError} />
  </AuthenticationLayout>;
}

import type { Metadata } from 'next';
import { ToastProvider } from '@/components/feedback/toast';
import { requireOnboardingOrigin } from '@/features/authentication/page-origin';
import { getNotificationMessages } from '@/features/notifications/messages';
import { WorkspaceProvider } from '@/features/staff-workspace/context';
import { WorkspaceFrame } from '@/features/staff-workspace/frame';
import { workspacePageSettings } from '@/features/staff-workspace/page-settings';
import { getAuthenticationMessages } from '@/features/authentication/messages';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';
import { getIntakeMockConfiguration } from '@/server/tax-filing-cases/intake-mock-runtime';
import { StaffIntakeSubmissionsProvider } from '@/features/staff-workspace/intake-submissions';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { labels } = await workspacePageSettings(params);
  return { title: labels.Metadata.title, robots: { index: false, follow: false } };
}

export default async function StaffLayout({ children, params }: {
  children: React.ReactNode; params: Promise<{ locale: string }>;
}) {
  const [origin, settings] = await Promise.all([requireOnboardingOrigin(), workspacePageSettings(params)]);
  const [authenticationMessages, notifications] = await Promise.all([
    getAuthenticationMessages(settings.locale),
    getNotificationMessages(settings.locale),
  ]);
  return (
    <ToastProvider dismissLabel={notifications.dismissLabel} viewportLabel={notifications.viewportLabel}>
      <WorkspaceProvider locale={settings.locale} labels={settings.labels} origin={origin}>
        <StaffIntakeSubmissionsProvider enabled={Boolean(getIntakeMockConfiguration())}>
          <WorkspaceFrame navigationLabels={settings.navigationLabels} authenticationMessages={authenticationMessages}
            preparationEnabled={isLocalPreparationPilotEnabled()}>{children}</WorkspaceFrame>
        </StaffIntakeSubmissionsProvider>
      </WorkspaceProvider>
    </ToastProvider>
  );
}

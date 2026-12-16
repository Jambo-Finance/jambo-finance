import type { Metadata } from 'next';
import { ToastProvider } from '@/components/feedback/toast';
import { requireOnboardingOrigin } from '@/features/authentication/page-origin';
import { getNotificationMessages } from '@/features/notifications/messages';
import { WorkspaceProvider } from '@/features/staff-workspace/context';
import { WorkspaceFrame } from '@/features/staff-workspace/frame';
import { workspacePageSettings } from '@/features/staff-workspace/page-settings';
import { getAuthenticationMessages } from '@/features/authentication/messages';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';
import { isOrdinaryPreparationPickupConfigured } from '@/server/tax-filing-cases/ordinary-intake-review-runtime';
import { getStaffIntakeSubmissionPolicy } from '@/server/tax-filing-cases/staff-intake-submission-policy';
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
  const intakePolicy = getStaffIntakeSubmissionPolicy(origin);
  const preparationEnabled = isLocalPreparationPilotEnabled() || isOrdinaryPreparationPickupConfigured(origin);
  return (
    <ToastProvider dismissLabel={notifications.dismissLabel} viewportLabel={notifications.viewportLabel}>
      <WorkspaceProvider locale={settings.locale} labels={settings.labels} origin={origin}>
        <StaffIntakeSubmissionsProvider rehearsalEnabled={Boolean(intakePolicy?.mockCaseIds.length)}
          ordinaryEnabled={Boolean(intakePolicy?.ordinaryAuthority)}>
          <WorkspaceFrame navigationLabels={settings.navigationLabels} authenticationMessages={authenticationMessages}
            preparationEnabled={preparationEnabled}>{children}</WorkspaceFrame>
        </StaffIntakeSubmissionsProvider>
      </WorkspaceProvider>
    </ToastProvider>
  );
}

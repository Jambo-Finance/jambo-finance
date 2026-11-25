'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import { AccountProfile, AccountSecurity } from '@/features/account-settings/sections';
import { accountSettingsLabels } from '@/features/account-settings/labels';
import { createAccountClient } from '@/features/client-account/account-client';
import { clientAccountLabels } from '@/features/client-account/labels';
import type { AccountProfile as OwnAccountProfile } from '@/features/authentication/account-contract';
import type { Locale } from '@/localization/routing';
import type { WorkspaceController } from './controller';
import { useWorkspace } from './context';
import { WorkspaceAccountSettingsSkeleton, WorkspaceAccountSurface } from './account-skeleton';
import { WorkspaceDesktopNotifications } from './desktop-notifications';

function OwnAccountSettings({ viewer, controller, locale, notifications, retry }: {
  viewer: string; controller: WorkspaceController; locale: Locale; notifications?: ReactNode; retry(): void;
}) {
  const [profile, setProfile] = useState<OwnAccountProfile | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const pending = new AbortController();
    let current = true;
    void createAccountClient().profile(pending.signal).then(value => {
      if (!current || pending.signal.aborted) return;
      const session = controller.session.getSnapshot();
      if (session.phase !== 'ready' && session.phase !== 'warning') return;
      if (value.viewer.userId !== viewer) { controller.denied(); return; }
      if (value.session.signInId !== session.status?.signInId || value.session.policy !== session.status?.policy) {
        // Own-account reads do not supply Staff admission. Rebind the shell to
        // the current sign-in before showing profile data under its timing.
        controller.session.invalidate();
        void controller.refresh();
        return;
      }
      setProfile(value);
    }, () => { if (current && !pending.signal.aborted) setFailed(true); });
    return () => { current = false; pending.abort(); };
  }, [viewer, controller]);
  const settings = accountSettingsLabels[locale];
  const accountLabels = clientAccountLabels[locale];
  const shown = profile?.viewer.userId === viewer ? profile : null;
  return shown ? <>
        <AccountProfile account={{ fullName: shown.account.name, email: shown.account.email, emailVerified: shown.account.emailVerified }} labels={settings.profile} />
        <AccountSecurity security={{ authenticatorVerified: shown.security.authenticator === 'verified',
          recoveryAcknowledged: shown.security.recoveryCodesSaved, hasPasskey: shown.security.hasPasskey }} labels={settings.security} />
        {notifications}
        <div className='workspace-actions'><Button asChild variant='secondary'><Link href='/account'>{accountLabels.title}</Link></Button></div>
      </> : failed ? <div className='workspace-actions'>
        <p role='alert'>{accountLabels.access.unavailable}</p>
        <Button variant='secondary' onClick={retry}>{accountLabels.access.retry}</Button>
      </div> : <WorkspaceAccountSettingsSkeleton />;
}

export function WorkspaceAccountPage() {
  const { state, labels, locale, controller } = useWorkspace();
  const [attempt, setAttempt] = useState(0);
  const viewer = state.admission?.viewer.userId;
  const sessionId = state.admission?.viewer.sessionId;
  return <WorkspaceAccountSurface labels={labels} role={state.admission ? labels.roles[state.admission.membership.role] : undefined}>
    {viewer && <OwnAccountSettings key={`${viewer}:${attempt}`} viewer={viewer} controller={controller} locale={locale}
      notifications={state.phase === 'active' && sessionId && state.admission?.capabilities.generalSupport
        ? <WorkspaceDesktopNotifications key={`${viewer}:${sessionId}:${state.epoch}`} viewerUserId={viewer}
          viewerSessionId={sessionId} epoch={state.epoch} /> : undefined}
      retry={() => setAttempt(value => value + 1)} />}
  </WorkspaceAccountSurface>;
}

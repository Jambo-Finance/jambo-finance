'use client';

import { useEffect, useState } from 'react';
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

function OwnAccountSettings({ viewer, controller, locale, retry }: {
  viewer: string; controller: WorkspaceController; locale: Locale; retry(): void;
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
        <div className='workspace-actions'><Button asChild variant='secondary'><Link href='/account'>{accountLabels.title}</Link></Button></div>
      </> : <div className='workspace-actions'>
        <p role={failed ? 'alert' : 'status'}>{failed ? accountLabels.access.unavailable : accountLabels.access.checking}</p>
        {failed && <Button variant='secondary' onClick={retry}>{accountLabels.access.retry}</Button>}
      </div>;
}

export function WorkspaceAccountPage() {
  const { state, labels, locale, controller } = useWorkspace();
  const [attempt, setAttempt] = useState(0);
  const viewer = state.admission?.viewer.userId;
  return <><header className='workspace-heading'><div><h1>{labels.account.title}</h1></div></header>
    <section className='workspace-panel'>
      <dl className='workspace-definition-list'><div><dt>{labels.common.role}</dt>
        <dd>{state.admission && labels.roles[state.admission.membership.role]}</dd></div></dl>
      {viewer && <OwnAccountSettings key={`${viewer}:${attempt}`} viewer={viewer} controller={controller} locale={locale}
        retry={() => setAttempt(value => value + 1)} />}
    </section></>;
}

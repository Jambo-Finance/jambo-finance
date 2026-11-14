'use client';

import { useCallback, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import { AccountProfile, AccountSecurity } from '../account-settings/sections';
import { PasskeyManager } from '../authentication/passkey-manager';
import { PasskeyEnrollment, type PasskeyEnrollmentLabels } from '../authentication/passkey-enrollment';
import type { AuthenticationMessage } from '../authentication/contracts';
import { useClientAccount } from './context';
import { PasswordResetPanel } from './password-reset-panel';

function dictionary(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function ClientAccountHome() {
  const { state, controller, labels, settingsLabels, origin, authenticationMessages, intakeLabels, locale } = useClientAccount();
  const intake = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const [passkeyOwner, setPasskeyOwner] = useState<string | null>(null);
  const passkeyButton = useRef<HTMLButtonElement>(null);
  const passkeyPanelId = useId();
  const [passkeyRevision, setPasskeyRevision] = useState(0);
  const profile = state.profile;
  const passkeyUserId = profile?.viewer.userId, passkeySessionId = profile?.viewer.sessionId;
  const refreshAccountAccess = useCallback(() => controller.refreshAccess(), [controller]);
  const refreshPasskeyOwner = useCallback(async () => {
    const current = await controller.refreshProfile();
    return Boolean(current && current.viewer.userId === passkeyUserId && current.viewer.sessionId === passkeySessionId);
  }, [controller, passkeyUserId, passkeySessionId]);
  if (state.phase !== 'active' || !profile) return null;
  const confirmLeaving = () => !intake.hasUnsavedWork || window.confirm(intakeLabels.leaveWarning);
  const native = dictionary(authenticationMessages.common.native);
  const passkey = dictionary(authenticationMessages.pages['passkey-setup']);
  const enrollmentLabels: PasskeyEnrollmentLabels = {
    nameLabel: passkey.nameLabel, nameHint: passkey.nameHint, add: passkey.add, adding: passkey.adding, added: passkey.added,
    checking: native.passkeyChecking, unsupported: native.passkeyUnsupported, noPlatform: native.passkeyPlatformUnavailable,
    addOtherDevice: passkey.addOtherDevice, reauthenticate: settingsLabels.security.passkeyFreshSignIn,
  };
  const enrollmentMessages = {
    ...Object.fromEntries(Object.entries(native).map(([key, value]) => [`native.${key}`, value])),
    'native.requestError': native.requestError,
    'native.requestUnconfirmed': native.requestUnconfirmed,
    'native.signInRequired': settingsLabels.security.passkeyFreshSignIn,
    'native.passkeyDuplicate': settingsLabels.security.passkeyDuplicate,
  } as Partial<Record<AuthenticationMessage, string>> & { 'native.requestError': string; 'native.requestUnconfirmed': string };

  return <>
    <nav className='account-local-nav' aria-label={labels.title}>
      <a href='#profile'>{labels.sections.profile}</a><a href='#security'>{labels.sections.security}</a>
    </nav>
    <div className='account-sheet'>
      <AccountProfile account={{ fullName: profile.account.name, email: profile.account.email, emailVerified: profile.account.emailVerified }} labels={settingsLabels.profile} />
      <AccountSecurity labels={settingsLabels.security} security={{ authenticatorVerified: profile.security.authenticator === 'verified',
        recoveryAcknowledged: profile.security.recoveryCodesSaved, hasPasskey: profile.security.hasPasskey }}
        passwordReset={<PasswordResetPanel key={JSON.stringify([profile.viewer, profile.account.email, origin, locale])}
          email={profile.account.email} origin={origin} locale={locale}
          disclosureLabel={settingsLabels.security.resetPassword} labels={labels.passwordReset} />}
        onAddPasskey={() => setPasskeyOwner(passkeyOwner === profile.viewer.userId ? null : profile.viewer.userId)}
        passkeyDisclosure={{ panelId: passkeyPanelId, expanded: passkeyOwner === profile.viewer.userId, buttonRef: passkeyButton }}
        passkeyManager={<PasskeyManager expectedViewer={profile.viewer} locale={locale} labels={settingsLabels.security.passkeyManager}
          refreshKey={passkeyRevision} onChanged={refreshPasskeyOwner} onAccessDenied={refreshAccountAccess} onReauthenticate={() => controller.reauthenticate()} />}
        onBeforeNavigate={confirmLeaving}
        onLock={() => void controller.session.lockNow()}
        onSignOut={() => {
          if (!confirmLeaving()) return;
          void controller.signOut();
        }} busy={state.refreshing}>
        {passkeyOwner === profile.viewer.userId && <div className='account-auth'>
          <PasskeyEnrollment key={`${profile.viewer.userId}:${profile.viewer.sessionId}`} origin={origin} expectedViewer={profile.viewer}
            labels={enrollmentLabels} messages={enrollmentMessages} onEnrolled={async () => {
              const current = await controller.refreshProfile();
              const confirmed = current?.viewer.userId === profile.viewer.userId && current.viewer.sessionId === profile.viewer.sessionId && current.security.hasPasskey;
              if (confirmed) setPasskeyRevision(value => value + 1);
              return Boolean(confirmed);
            }} onReauthenticate={() => controller.reauthenticate()} />
          <div className='account-settings-actions'><Button variant='secondary' onClick={() => {
            setPasskeyOwner(null); passkeyButton.current?.focus();
          }}>{settingsLabels.security.cancelPasskey}</Button></div>
        </div>}
      </AccountSecurity>
    </div>
  </>;
}

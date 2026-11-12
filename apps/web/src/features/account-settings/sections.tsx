'use client';

import type { ReactNode, Ref } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import type english from '../../../message-catalogs/account/settings/en.json';
import './settings.css';

export type AccountSettingsLabels = typeof english;
export type AccountIdentityView = Readonly<{
  fullName: string | null;
  email: string;
  emailVerified: boolean;
}>;
export type AccountSecurityView = Readonly<{
  authenticatorVerified: boolean;
  recoveryAcknowledged: boolean;
  hasPasskey: boolean;
}>;

/** Account presentation is shared; each host retains its own admission checks. */
export function AccountProfile({ account, labels }: {
  account: AccountIdentityView;
  labels: AccountSettingsLabels['profile'];
}) {
  return <section id='profile' tabIndex={-1} className='account-settings-section' aria-labelledby='account-profile-title'>
    <h2 id='account-profile-title'>{labels.title}</h2>
    <dl className='account-identity'>
      <div><dt>{labels.fullName}</dt><dd>{account.fullName?.trim() || labels.missingName}</dd></div>
      <div><dt>{labels.email}</dt><dd>{account.email}
        {account.emailVerified && <span className='account-positive'>{labels.verified}</span>}
      </dd></div>
    </dl>
    <p className='account-settings-note'>{labels.nameReadOnly}</p>
  </section>;
}

export function AccountSecurity({ security, labels, passwordReset, onAddPasskey, passkeyDisclosure, passkeyManager, onLock, onSignOut, onBeforeNavigate, busy = false, children }: {
  security: AccountSecurityView;
  labels: AccountSettingsLabels['security'];
  passwordReset?: ReactNode;
  onAddPasskey?: () => void;
  passkeyDisclosure?: { panelId: string; expanded: boolean; buttonRef: Ref<HTMLButtonElement> };
  passkeyManager?: ReactNode;
  onLock?: () => void;
  onSignOut?: () => void;
  onBeforeNavigate?: () => boolean;
  busy?: boolean;
  children?: ReactNode;
}) {
  return <section id='security' tabIndex={-1} className='account-settings-section' aria-labelledby='account-security-title'>
    <h2 id='account-security-title'>{labels.title}</h2>
    <div className='account-security-row' data-account-password-reset={passwordReset ? true : undefined}>
      <div><h3>{labels.passwordTitle}</h3><p>{labels.passwordDescription}</p></div>
      {passwordReset ?? <Button asChild variant='secondary'><Link href='/forgot-password'
        onClick={event => { if (onBeforeNavigate && !onBeforeNavigate()) event.preventDefault(); }}>{labels.resetPassword}</Link></Button>}
    </div>
    <div className='account-security-row'>
      <div><h3>{labels.authenticatorTitle}</h3>
        {security.authenticatorVerified && <p className='account-positive'>{labels.authenticatorVerified}</p>}
        {security.recoveryAcknowledged && <p>{labels.recoveryAcknowledged}</p>}
      </div>
    </div>
    <div className='account-security-row account-passkeys'>
      <div><h3>{labels.passkeysTitle}</h3><p>{passkeyManager ? labels.passkeyManager.description : security.hasPasskey ? labels.passkeyPresent : labels.passkeyAbsent}</p></div>
      {onAddPasskey && <Button disabled={busy} onClick={onAddPasskey} ref={passkeyDisclosure?.buttonRef}
        aria-expanded={passkeyDisclosure?.expanded} aria-controls={passkeyDisclosure?.panelId}>{labels.addPasskey}</Button>}
      {passkeyManager && <div className='account-security-task'>{passkeyManager}</div>}
      {(children || passkeyDisclosure) && <div id={passkeyDisclosure?.panelId}
        hidden={passkeyDisclosure ? !passkeyDisclosure.expanded : undefined} className='account-security-task'>{children}</div>}
    </div>
    {(onLock || onSignOut) && <div className='account-security-row'>
      <div><h3>{labels.sessionTitle}</h3><p>{labels.sessionDescription}</p></div>
      <div className='account-settings-actions'>
        {onLock && <Button variant='secondary' disabled={busy} onClick={onLock}>{labels.lockNow}</Button>}
        {onSignOut && <Button variant='secondary' disabled={busy} onClick={onSignOut}>{labels.signOut}</Button>}
      </div>
    </div>}
  </section>;
}

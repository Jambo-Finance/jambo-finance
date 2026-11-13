'use client';

import { useEffect, useId, useRef } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import type { AccountSessionSnapshot } from '../staff-session/controller';
import type { StaffSessionLabels } from '../staff-session/labels';
import type { DashboardLabels } from './labels';
import { DashboardLockSlideshow } from './lock-slideshow';

export function dashboardSessionRecovery(session: AccountSessionSnapshot): boolean {
  const terminal = session.status?.state === 'locked' || session.status?.reason === 'SESSION_ABSOLUTE_EXPIRED';
  return session.phase === 'locked' || session.phase === 'locking' || session.phase === 'lock-unconfirmed'
    || (terminal && ['reauthenticate', 'checking', 'concealed', 'unavailable'].includes(session.phase));
}

export function ClientDashboardSessionLock({ session, labels, sessionLabels, signInHref, signOut, retryLock, retryAccess }: {
  session: AccountSessionSnapshot;
  labels: DashboardLabels;
  sessionLabels: StaffSessionLabels;
  signInHref: string;
  signOut: () => void;
  retryLock: () => void;
  retryAccess: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const slideshowHeadingId = useId();
  const lock = labels.lock;
  const locking = session.phase === 'locking';
  const checking = session.phase === 'checking' || session.phase === 'concealed';
  const uncertain = session.phase === 'lock-unconfirmed';
  const unavailable = session.phase === 'unavailable';
  const settled = session.phase === 'locked' || session.phase === 'reauthenticate';
  // Once the server confirms a lock, a foreground check uses the same recovery
  // layout until it supplies a new result.
  const showLock = settled || checking;
  const title = locking ? lock.locking : uncertain ? sessionLabels.lockUnconfirmedTitle
    : unavailable ? sessionLabels.deniedTitle : lock.title;
  const body = showLock ? session.status?.reason === 'SESSION_IDLE_EXPIRED' ? lock.idle
    : session.status?.reason === 'SESSION_ABSOLUTE_EXPIRED' ? lock.expired : lock.manual
    : uncertain ? lock.uncertain : unavailable ? sessionLabels.unavailable : null;

  useEffect(() => {
    if ((showLock || uncertain || unavailable) && document.visibilityState === 'visible') heading.current?.focus();
  }, [showLock, uncertain, unavailable]);

  return <div className='client-dashboard-lock'>
    <div className='client-dashboard-lock-backdrop' aria-hidden='true'>
      <div><span /><span /><span /></div>
    </div>
    <section className='client-dashboard-lock-message' aria-busy={locking || checking}>
      <span className='client-dashboard-lock-mark' aria-hidden='true'><span /></span>
      <h1 ref={heading} tabIndex={-1} role={locking ? 'status' : undefined}>{title}</h1>
      {body && <p role={uncertain || unavailable ? 'alert' : undefined}>{body}</p>}
      {(showLock || uncertain || unavailable) && <div className='account-action-row'>
        {settled && <Button asChild><Link href={signInHref} prefetch={false}>{lock.signIn}</Link></Button>}
        {checking && <Button disabled>{lock.signIn}</Button>}
        {uncertain && <Button onClick={retryLock}>{lock.retry}</Button>}
        {unavailable && <Button variant='secondary' onClick={retryAccess}>{sessionLabels.checkAgain}</Button>}
      </div>}
      <div className='client-dashboard-lock-links'>
        {(showLock || uncertain || unavailable) && <button type='button' disabled={checking} onClick={signOut}>{lock.signOut}</button>}
        <Link href='/home' prefetch={false}>{labels.navigation.home}</Link>
      </div>
    </section>
    <aside className='client-dashboard-lock-detail'>
      <h2 id={slideshowHeadingId}>{lock.workTitle}</h2>
      <p>{lock.workBody}</p>
      <DashboardLockSlideshow labels={lock.slideshow} headingId={slideshowHeadingId} />
    </aside>
  </div>;
}

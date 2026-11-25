'use client';

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { usePathname, useRouter } from '@/localization/navigation';
import type { AccountSessionController } from '../staff-session/controller';
import { authenticationContinuationForPathname, sessionRecoveryContinuation, withAuthenticationContinuation,
  type AuthenticationContinuation } from './continuation';
import { sessionRedirectReason } from './session-redirect';

/** Shared client/staff navigation; server services still authorize every action. */
export function useSessionRedirect({ controller, disabled = false, onReauthenticate, sessionEndedHref,
  continuation: selectedContinuation }: {
  controller: AccountSessionController;
  disabled?: boolean;
  onReauthenticate?: () => void;
  sessionEndedHref?: () => string;
  continuation?: AuthenticationContinuation | null;
}): void {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const pathname = usePathname(), router = useRouter();
  const authenticated = useRef(false), handled = useRef(false);
  const lastConfirmedPolicy = useRef<'admin' | 'staff' | 'client' | null>(null);

  useEffect(() => {
    if (disabled) return;
    if (['ready', 'warning'].includes(snapshot.phase)
      && (snapshot.status?.state === 'active' || snapshot.status?.state === 'warning')) {
      authenticated.current = true;
      lastConfirmedPolicy.current = snapshot.status.policy;
      handled.current = false;
    }
    const reason = sessionRedirectReason(snapshot, authenticated.current);
    if (!reason || handled.current) return;
    // A retained policy selects presentation only. The host still requires a
    // new strong sign-in and current resource admission before revealing data.
    const policy = snapshot.sessionRequired ? lastConfirmedPolicy.current : snapshot.status?.policy;
    if (reason === 'session-ended' && policy === 'admin' && onReauthenticate) {
      handled.current = true;
      onReauthenticate();
      return;
    }
    const continuation = selectedContinuation === undefined
      ? authenticationContinuationForPathname(pathname) : selectedContinuation;
    if (!continuation) return;
    handled.current = true;
    router.replace(reason === 'session-ended'
      ? sessionEndedHref?.() ?? withAuthenticationContinuation('/sign-in?notice=session-ended', sessionRecoveryContinuation(continuation))
      : withAuthenticationContinuation('/sign-in', continuation));
  }, [controller, disabled, onReauthenticate, pathname, router, selectedContinuation, sessionEndedHref, snapshot]);
}

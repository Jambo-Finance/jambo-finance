'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import { sessionChangeChannel, type StaffSessionController } from './controller';
import type { StaffSessionLabels } from './labels';
import './session-panel.css';

/** Mount in a client host; the host gates case reveal on current server access. */
export function StaffSessionPanel({ controller, labels, onReauthenticate, onActivity, enabled = true, checkOnWindowFocus = true,
  clientToolbar = false, accessPending = false, lockInConversation = false, lockIcon }: {
  controller: StaffSessionController;
  labels: StaffSessionLabels;
  onReauthenticate: () => void;
  onActivity?: (event: Event) => void;
  enabled?: boolean;
  checkOnWindowFocus?: boolean;
  clientToolbar?: boolean;
  accessPending?: boolean;
  lockInConversation?: boolean;
  lockIcon?: ReactNode;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const heading = useRef<HTMLHeadingElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const renewButton = useRef<HTMLButtonElement>(null);
  const restoreToolbarFocus = useRef(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const needsForegroundCheck = useRef(true);
  const checkOnReturn = useCallback(() => {
    if (document.visibilityState !== 'visible' || !needsForegroundCheck.current) return;
    needsForegroundCheck.current = false;
    void controller.resume();
  }, [controller]);
  useEffect(() => {
    if (!enabled) { controller.conceal(); return; }
    const visible = () => document.visibilityState === 'visible';
    needsForegroundCheck.current = true;
    const visibility = () => {
      // The first visible event after leaving checks access, even if its partner arrives later.
      if (visible()) checkOnReturn();
      else {
        needsForegroundCheck.current = true;
        controller.conceal();
      }
    };
    const activity = (event: Event) => {
      if (!visible() || !event.isTrusted) return;
      // Explicit Lock and Keep working own their request on both surfaces.
      if (event.target instanceof Element && event.target.closest('[data-session-action],[data-client-session-toolbar] button,[data-client-session-lock]')) return;
      if (onActivity) onActivity(event);
      else void controller.activity();
    };
    document.addEventListener('visibilitychange', visibility);
    const activityEvents = ['keydown', 'pointerdown', 'submit', 'wheel', 'touchmove'];
    for (const name of activityEvents) document.addEventListener(name, activity, { capture: true, passive: true });
    let stopChanges = () => {};
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const activeChannel = new BroadcastChannel(sessionChangeChannel);
        channel.current = activeChannel;
        activeChannel.onmessage = (event: MessageEvent<unknown>) => {
          // A hint only. It carries no credentials or tax/case content and cannot
          // grant access, extend activity or select a different session.
          if (event.data === 'changed' && visible()) void controller.refresh();
        };
        // Publish synchronously, before an Auth change can unmount this panel.
        stopChanges = controller.subscribeChanges(() => activeChannel.postMessage('changed'));
      } catch { channel.current = null; }
    }
    // Wait out React's development effect replay before dispatching the first request.
    let mounted = true;
    if (visible()) queueMicrotask(() => { if (mounted) checkOnReturn(); });
    else visibility();
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', visibility);
      for (const name of activityEvents) document.removeEventListener(name, activity, { capture: true });
      stopChanges(); channel.current?.close(); channel.current = null; controller.conceal();
    };
  }, [checkOnReturn, clientToolbar, controller, enabled, onActivity]);
  useEffect(() => {
    if (!enabled || !checkOnWindowFocus) return;
    const blur = () => { needsForegroundCheck.current = true; };
    window.addEventListener('focus', checkOnReturn);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('focus', checkOnReturn);
      window.removeEventListener('blur', blur);
    };
  }, [checkOnReturn, checkOnWindowFocus, enabled]);
  useEffect(() => {
    const delay = controller.nextTimerDelay();
    if (delay === null) return;
    const timeout = window.setTimeout(() => { void controller.tick(); }, delay);
    return () => window.clearTimeout(timeout);
  }, [controller, state]);
  useEffect(() => {
    if (document.visibilityState === 'visible' && ['locked', 'reauthenticate', 'denied', 'lock-unconfirmed'].includes(state.phase)) heading.current?.focus();
  }, [state.phase]);
  useLayoutEffect(() => {
    if (state.phase === 'warning' || !restoreToolbarFocus.current) return;
    restoreToolbarFocus.current = false;
    if (state.phase === 'ready' && document.visibilityState === 'visible'
      && (document.activeElement === renewButton.current || document.activeElement === document.body)) {
      const target = lockInConversation
        ? toolbar.current?.closest('main')?.querySelector<HTMLButtonElement>('[data-client-session-lock]:enabled')
        : toolbar.current;
      target?.focus({ preventScroll: true });
    }
  }, [lockInConversation, state.phase]);

  if (!enabled) return null;
  const pending = accessPending || state.phase === 'checking' || state.phase === 'concealed';
  const warning = state.phase === 'warning';
  if (clientToolbar && (pending || state.phase === 'ready' || warning)) {
    const warn = warning && !pending;
    return <div ref={toolbar} tabIndex={-1} className='staff-session-toolbar' data-client-session-toolbar=''
      data-client-session-warning={warn || undefined}>
      <div className='client-session-warning-copy'>
        <p aria-hidden='true'>{labels.warningTitle}</p>
        <p role='status'>{warn ? labels.warningTitle : ''}</p>
      </div>
      <div className='client-session-actions' aria-busy={warn && state.busy}>
        <Button ref={renewButton} data-session-action='' data-reserved={!warn || undefined} disabled={!warn}
          onClick={event => {
            restoreToolbarFocus.current = document.activeElement === event.currentTarget;
            void controller.keepWorking();
          }}>{labels.keepWorking}</Button>
        {!lockInConversation && <ClientSessionLockButton label={labels.lockNow} disabled={pending}
          icon={warn ? undefined : lockIcon} reserved={pending} onLock={controller.lockNow} />}
      </div>
    </div>;
  }
  if (pending) return <div className='staff-session-toolbar' aria-hidden='true'>
    <Skeleton className='h-11 w-24 rounded-lg' />
  </div>;
  if (state.phase === 'ready') return <div className='staff-session-toolbar'>
    <Button data-session-action='' variant='secondary' onClick={() => void controller.lockNow()}>{labels.lockNow}</Button>
  </div>;
  const locking = state.phase === 'locking';
  const unconfirmed = state.phase === 'lock-unconfirmed';
  const reauthenticate = state.phase === 'locked' || state.phase === 'reauthenticate';
  const title = warning ? labels.warningTitle : locking ? labels.locking : unconfirmed ? labels.lockUnconfirmedTitle
    : reauthenticate ? labels.lockedTitle : labels.deniedTitle;
  const body = warning ? labels.warningBody : unconfirmed ? labels.lockUnconfirmedBody
    : reauthenticate ? labels.lockedBody : state.phase === 'denied' ? labels.deniedBody
      : state.phase === 'unavailable' ? labels.unavailable : '';
  return <section className='staff-session-panel' aria-busy={state.busy}>
    <div role={warning ? 'status' : undefined}>
      <h2 ref={heading} tabIndex={-1}>{title}</h2>
      {body && <p>{body}</p>}
    </div>
    <div className='staff-session-actions'>
      {warning && <><Button data-session-action='' onClick={() => void controller.keepWorking()}>{labels.keepWorking}</Button>
        <Button data-session-action='' variant='secondary' onClick={() => void controller.lockNow()}>{labels.lockNow}</Button></>}
      {reauthenticate && <Button onClick={onReauthenticate}>{labels.signIn}</Button>}
      {unconfirmed && <Button disabled={state.busy} onClick={() => void controller.lockNow()}>{labels.retryLock}</Button>}
      {!warning && !reauthenticate && !locking && !unconfirmed && <Button variant='secondary' onClick={() => void controller.resume()}>{labels.checkAgain}</Button>}
    </div>
  </section>;
}

export function ClientSessionLockButton({ label, disabled, reserved, onLock, icon }: {
  label: string; disabled?: boolean; reserved?: boolean; onLock?: () => Promise<unknown>; icon?: ReactNode;
}) {
  return <Button variant='secondary' data-client-session-lock='' data-reserved={reserved || undefined} disabled={disabled}
    size={icon ? 'icon' : 'default'} aria-label={icon ? label : undefined} title={icon ? label : undefined}
    onClick={() => void onLock?.()}>{icon ?? label}</Button>;
}

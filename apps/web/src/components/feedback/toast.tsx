'use client';

import {
  createContext, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject,
} from 'react';
import { toast as sonner, useSonner, type ToastT } from 'sonner';
import { Toaster } from '@/components/ui/sonner';
import './toast.css';

export type ToastInput = Readonly<{
  id?: string;
  title: string;
  description?: string;
  variant?: 'info' | 'success' | 'error';
  duration?: number;
  /** Optional actions must be safe to ignore. */
  action?: Readonly<{ label: string; onClick: () => void }>;
}>;

type ToastController = { toast(input: ToastInput): string; dismiss(id: string): void };
type ToastDurations = Map<ToastT['id'], number>;
const ToastContext = createContext<ToastController | null>(null);
const defaultDuration = 6_000;
const hotkey = ['F8'];
const offset = {
  top: 'calc(var(--toast-top-offset, 5.5rem) + env(safe-area-inset-top))',
  right: 'max(1rem, env(safe-area-inset-right))',
  left: 'max(1rem, env(safe-area-inset-left))',
};
const toasterStyle = {
  '--normal-bg': 'var(--secondary)',
  '--normal-text': 'var(--foreground)',
  '--normal-border': 'var(--border)',
  '--border-radius': '.75rem',
  '--width': 'min(26rem, calc(100vw - 2rem - env(safe-area-inset-left) - env(safe-area-inset-right)))',
  zIndex: 60,
} as CSSProperties;

function scopedToasts(scope: string) {
  return sonner.getToasts().filter((entry): entry is ToastT => 'toasterId' in entry && entry.toasterId === scope);
}

function subscribeToWindow(callback: () => void) {
  document.addEventListener('visibilitychange', callback);
  window.addEventListener('focus', callback);
  window.addEventListener('blur', callback);
  return () => {
    document.removeEventListener('visibilitychange', callback);
    window.removeEventListener('focus', callback);
    window.removeEventListener('blur', callback);
  };
}

function NotificationHost({ scope, durations, dismissLabel, viewportLabel }: {
  scope: string;
  durations: RefObject<ToastDurations>;
  dismissLabel: string;
  viewportLabel: string;
}) {
  const { toasts } = useSonner();
  const active = useMemo(() => toasts.filter(entry => entry.toasterId === scope), [scope, toasts]);
  const host = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const foreground = useSyncExternalStore(subscribeToWindow, () => !document.hidden && document.hasFocus(), () => false);

  // Sonner handles rendering, actions and swipes. Its timer does not pause on
  // ordinary keyboard focus, so app notices use one focus-aware clock here.
  useEffect(() => {
    const remaining = durations.current;
    const live = new Set(scopedToasts(scope).map(entry => entry.id));
    for (const id of remaining.keys()) if (!live.has(id)) remaining.delete(id);
    const node = host.current;
    const pointerOverToast = hovered && node?.matches(':hover');
    const focusWithinToast = focused && node?.contains(document.activeElement);
    if (!foreground || pointerOverToast || focusWithinToast) return;

    const started = performance.now();
    const timers = active.filter(entry => live.has(entry.id)).map(({ id }) => {
      const duration = remaining.get(id) ?? defaultDuration;
      return { id, duration, timer: window.setTimeout(() => sonner.dismiss(id), duration) };
    });
    return () => {
      const elapsed = performance.now() - started;
      for (const { id, duration, timer } of timers) {
        window.clearTimeout(timer);
        remaining.set(id, Math.max(0, duration - elapsed));
      }
    };
  }, [active, durations, focused, foreground, hovered, scope]);

  function dismissFromKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
    const focusedId = event.target.closest('[data-sonner-toast]')?.getAttribute('data-testid');
    const entry = active.find(item => item.testId === focusedId) ?? active[0];
    if (entry) sonner.dismiss(entry.id);
  }

  return <div ref={host}
    onPointerEnter={event => { if (event.pointerType !== 'touch') setHovered(true); }}
    onPointerLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
    onKeyDown={dismissFromKeyboard}>
    <Toaster id={scope} position='top-right' hotkey={hotkey} visibleToasts={3} closeButton
      customAriaLabel={`${viewportLabel} (F8)`} offset={offset} mobileOffset={offset}
      className='toaster group app-toast-viewport' style={toasterStyle}
      toastOptions={{ closeButtonAriaLabel: dismissLabel, classNames: { toast: 'cn-toast app-toast' } }} />
  </div>;
}

/** Shared Sonner host for safe localized notices in the current locale layout. */
export function ToastProvider({ children, dismissLabel, viewportLabel }: {
  children: ReactNode;
  dismissLabel: string;
  viewportLabel: string;
}) {
  const scope = useId();
  const sequence = useRef(0);
  const durations = useRef<ToastDurations>(new Map());
  const controller = useMemo<ToastController>(() => ({
    toast(input) {
      const nativeId = `${scope}-${++sequence.current}`;
      const id = input.id || nativeId;
      if (!input.title.trim() || scopedToasts(scope).some(entry => entry.testId === id)) return id;
      const duration = typeof input.duration === 'number' && Number.isFinite(input.duration) ? input.duration : defaultDuration;
      durations.current.set(nativeId, Math.max(defaultDuration, Math.min(30_000, duration)));
      sonner[input.variant ?? 'info'](input.title, {
        id: nativeId, toasterId: scope, testId: id, duration: Infinity,
        description: input.description, action: input.action,
      });
      return id;
    },
    dismiss(id) {
      const entry = scopedToasts(scope).find(item => item.testId === id);
      if (entry) sonner.dismiss(entry.id);
    },
  }), [scope]);

  useEffect(() => () => {
    for (const entry of scopedToasts(scope)) sonner.dismiss(entry.id);
  }, [scope]);

  return <ToastContext value={controller}>
    <NotificationHost scope={scope} durations={durations} dismissLabel={dismissLabel} viewportLabel={viewportLabel} />
    {children}
  </ToastContext>;
}

export function useToast(): ToastController {
  const controller = useContext(ToastContext);
  if (!controller) throw new Error('Toast messages require ToastProvider.');
  return controller;
}

'use client';

import { createContext, useCallback, useContext, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Toast } from 'radix-ui';
import { Button } from '@/components/controls/button';
import { enqueueToast, removeToast, type ToastEntry, type ToastInput } from './toast-state';
import './toast.css';

export type { ToastInput } from './toast-state';
type ToastController = { toast(input: ToastInput): string; dismiss(id: string): void };
const ToastContext = createContext<ToastController | null>(null);

function focusedToastId(): string | undefined {
  return document.activeElement instanceof HTMLElement
    ? document.activeElement.closest<HTMLElement>('[data-toast-id]')?.dataset.toastId : undefined;
}

function ToastStatusIcon({ variant }: { variant: ToastEntry['variant'] }) {
  return <svg className='toast-icon' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='1.8' aria-hidden='true'>
    <circle cx='12' cy='12' r='9' />
    {variant === 'success' ? <path d='m7.5 12 3 3 6-6' strokeLinecap='round' strokeLinejoin='round' />
      : variant === 'error' ? <><path d='M12 7v6' strokeLinecap='round' /><circle cx='12' cy='17' r='.8' fill='currentColor' stroke='none' /></>
      : <><path d='M12 11v6' strokeLinecap='round' /><circle cx='12' cy='7' r='.8' fill='currentColor' stroke='none' /></>}
  </svg>;
}

/** Mount once in the locale layout. Supply only safe localized product copy;
 * credentials, recovery material and sensitive case content do not belong here.
 * Radix owns announcements, timer pauses, swipe and keyboard dismissal. */
export function ToastProvider({ children, dismissLabel, viewportLabel }: {
  children: ReactNode;
  dismissLabel: string;
  viewportLabel: string;
}) {
  const [entries, setEntries] = useState<readonly ToastEntry[]>([]);
  const prefix = useId();
  const sequence = useRef(0);
  const viewport = useRef<HTMLOListElement>(null);
  const toast = useCallback((input: ToastInput) => {
    const id = input.id || `${prefix}-${++sequence.current}`;
    const focusedId = focusedToastId();
    setEntries(current => enqueueToast(current, input, id, focusedId));
    return id;
  }, [prefix]);
  const dismiss = useCallback((id: string) => {
    if (focusedToastId() === id) viewport.current?.focus({ preventScroll: true });
    setEntries(current => removeToast(current, id));
  }, []);
  const controller = useMemo(() => ({ toast, dismiss }), [toast, dismiss]);
  return <ToastContext value={controller}>
    <Toast.Provider label={viewportLabel} swipeDirection='right'>
      {children}
      {entries.map(entry => <Toast.Root key={entry.id} className='toast-notice' data-toast-id={entry.id} data-variant={entry.variant}
        type={entry.variant === 'error' ? 'foreground' : 'background'} duration={entry.duration} open onOpenChange={open => { if (!open) dismiss(entry.id); }}>
        <ToastStatusIcon variant={entry.variant} />
        <div className='toast-content'>
          <Toast.Title className='toast-title'>{entry.title}</Toast.Title>
          {entry.description && <Toast.Description className='toast-description'>{entry.description}</Toast.Description>}
          <div className='toast-actions'>
            {entry.action && <Toast.Action asChild altText={entry.action.label}>
              <Button variant='secondary' onClick={entry.action.onClick}>{entry.action.label}</Button>
            </Toast.Action>}
            <Toast.Close asChild><Button variant='secondary'>{dismissLabel}</Button></Toast.Close>
          </div>
        </div>
      </Toast.Root>)}
      <Toast.Viewport ref={viewport} className='toast-viewport' label={`${viewportLabel} (F8)`} />
    </Toast.Provider>
  </ToastContext>;
}

export function useToast(): ToastController {
  const controller = useContext(ToastContext);
  if (!controller) throw new Error('Toast messages require ToastProvider.');
  return controller;
}

'use client';

import type { ComponentProps, RefObject } from 'react';
import { Dialog as Primitive } from 'radix-ui';
import { mergeTailwindClassNames } from '@/lib/tailwind-class-names';
import './dialog.css';

export const Dialog = Primitive.Root;
export const DialogTrigger = Primitive.Trigger;
export const DialogClose = Primitive.Close;
export const DialogTitle = Primitive.Title;
export const DialogDescription = Primitive.Description;

export type DialogFocusReturn = {
  opener: HTMLElement;
  fallbackRef: RefObject<HTMLElement | null>;
};

type DialogContentProps = ComponentProps<typeof Primitive.Content> & {
  container?: HTMLElement;
  overlayClassName?: string;
  dismissOnInteractOutside?: boolean;
  returnFocus?: DialogFocusReturn;
};

function focusTarget(target: HTMLElement | null) {
  if (!target?.isConnected || target.matches(':disabled')
    || target.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"]')) return false;
  target.focus();
  return target.ownerDocument.activeElement === target;
}

/** Shared presentation over the same Radix primitive used by shadcn Dialog.
 * Dialogs without a Trigger can provide an opener and a stable fallback. */
export function DialogContent({ className, container, overlayClassName, dismissOnInteractOutside = false, returnFocus,
  onCloseAutoFocus, onInteractOutside, ...props }: DialogContentProps) {
  return <Primitive.Portal container={container}>
    <Primitive.Overlay className={mergeTailwindClassNames('dialog-overlay', overlayClassName)} />
    <Primitive.Content {...props} className={mergeTailwindClassNames('dialog-content', className)}
      onCloseAutoFocus={event => {
        onCloseAutoFocus?.(event);
        if (!event.defaultPrevented && returnFocus
          && (focusTarget(returnFocus.opener) || focusTarget(returnFocus.fallbackRef.current))) {
          event.preventDefault();
        }
      }}
      onInteractOutside={event => {
        onInteractOutside?.(event);
        // Existing action dialogs require an explicit action or Escape to close.
        if (!dismissOnInteractOutside) event.preventDefault();
      }} />
  </Primitive.Portal>;
}

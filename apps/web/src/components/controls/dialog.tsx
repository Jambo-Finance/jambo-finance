'use client';

import { useRef, type ComponentProps } from 'react';
import { Dialog as Primitive } from 'radix-ui';
import { mergeTailwindClassNames } from '@/lib/tailwind-class-names';
import './dialog.css';

export const Dialog = Primitive.Root;
export const DialogTrigger = Primitive.Trigger;
export const DialogClose = Primitive.Close;
export const DialogTitle = Primitive.Title;
export const DialogDescription = Primitive.Description;

type DialogContentProps = ComponentProps<typeof Primitive.Content> & {
  overlayClassName?: string;
  dismissOnInteractOutside?: boolean;
};

/** Shared presentation over the same Radix primitive used by shadcn Dialog.
 * Feature controllers own open state, dismissal locks and protected completion. */
export function DialogContent({ className, overlayClassName, dismissOnInteractOutside = false, onOpenAutoFocus,
  onCloseAutoFocus, onInteractOutside, ...props }: DialogContentProps) {
  const opener = useRef<HTMLElement | null>(null);
  return <Primitive.Portal>
    <Primitive.Overlay className={mergeTailwindClassNames('dialog-overlay', overlayClassName)} />
    <Primitive.Content {...props} className={mergeTailwindClassNames('dialog-content', className)}
      onOpenAutoFocus={event => {
        // Conditional action dialogs have no persistent DialogTrigger.
        opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        onOpenAutoFocus?.(event);
      }}
      onCloseAutoFocus={event => {
        onCloseAutoFocus?.(event);
        if (!event.defaultPrevented && opener.current?.isConnected) {
          event.preventDefault();
          opener.current.focus();
        }
      }}
      onInteractOutside={event => {
        onInteractOutside?.(event);
        // Existing action dialogs require an explicit action or Escape to close.
        if (!dismissOnInteractOutside) event.preventDefault();
      }} />
  </Primitive.Portal>;
}

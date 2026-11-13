'use client';

import { Popover } from 'radix-ui';
import { useRef, type ComponentProps, type ReactElement } from 'react';

type NavigationPopoverProps = ComponentProps<typeof Popover.Content> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
};

export function NavigationPopover({ open, onOpenChange, trigger, children,
  side = 'bottom', collisionPadding = 16, onClick, onCloseAutoFocus, ...content }: NavigationPopoverProps) {
  const followingLink = useRef(false);
  return <Popover.Root open={open} onOpenChange={onOpenChange}>
    <Popover.Trigger asChild>{trigger}</Popover.Trigger>
    <Popover.Portal>
      <Popover.Content {...content} side={side} collisionPadding={collisionPadding}
        onClick={event => {
          onClick?.(event);
          if (event.target instanceof Element && event.target.closest('a[href]')) {
            followingLink.current = true;
            onOpenChange(false);
          }
        }}
        onCloseAutoFocus={event => {
          onCloseAutoFocus?.(event);
          // A followed link owns the next focus location.
          if (followingLink.current) event.preventDefault();
          followingLink.current = false;
        }}>
        {children}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

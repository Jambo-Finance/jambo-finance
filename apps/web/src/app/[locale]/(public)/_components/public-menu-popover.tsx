"use client";

import { Popover } from "radix-ui";
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";

export default function PublicMenuPopover({
  children,
  navigationLabel,
  renderTrigger,
}: {
  children: ReactNode;
  navigationLabel: string;
  renderTrigger: (open: boolean, loading?: boolean) => ReactElement;
}) {
  const [open, setOpen] = useState(true);
  const followingLink = useRef(false);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 851px)");
    const closeOnDesktop = () => {
      if (desktop.matches) setOpen(false);
    };
    closeOnDesktop();
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>{renderTrigger(open, false)}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="public-menu-panel"
          data-jambo-finance-glass-surface
          aria-label={navigationLabel}
          side="bottom"
          align="end"
          sideOffset={12}
          collisionPadding={16}
          onCloseAutoFocus={event => {
            // Returning to the trigger would scroll away from an in-page link.
            if (followingLink.current) event.preventDefault();
            followingLink.current = false;
          }}
        >
          <nav
            className="public-menu-links"
            aria-label={navigationLabel}
            onClick={event => {
              if (event.target instanceof Element && event.target.closest("a[href]")) {
                followingLink.current = true;
                setOpen(false);
              }
            }}
          >
            {children}
          </nav>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

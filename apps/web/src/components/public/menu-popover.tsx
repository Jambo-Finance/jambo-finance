"use client";

import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { NavigationPopover } from "@/components/controls/navigation-popover";

export default function PublicMenuPopover({
  children,
  navigationLabel,
  renderTrigger,
  preferences,
}: {
  children: ReactNode;
  navigationLabel: string;
  renderTrigger: (open: boolean, loading?: boolean) => ReactElement;
  preferences: ReactNode;
}) {
  const [open, setOpen] = useState(true);

  useEffect(() => {
    const desktop = window.matchMedia("(width > 1000px)");
    const closeOnDesktop = () => {
      if (desktop.matches) setOpen(false);
    };
    closeOnDesktop();
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  return (
    <NavigationPopover open={open} onOpenChange={setOpen} trigger={renderTrigger(open, false)}
      className="public-menu-panel" data-jambo-finance-glass-surface aria-label={navigationLabel}
      align="end" sideOffset={32}
      onInteractOutside={event => {
        if (event.target instanceof Element
          && event.target.closest('.public-language-content, .public-language-trigger[data-placement="header"]')) {
          event.preventDefault();
        }
      }}>
      <nav className="public-menu-links" aria-label={navigationLabel}>{children}</nav>
      <div className="public-menu-preferences">{preferences}</div>
    </NavigationPopover>
  );
}

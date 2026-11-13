"use client";

import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { NavigationPopover } from "@/components/controls/navigation-popover";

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
    <NavigationPopover open={open} onOpenChange={setOpen} trigger={renderTrigger(open, false)}
      className="public-menu-panel" data-jambo-finance-glass-surface aria-label={navigationLabel}
      align="end" sideOffset={12}>
      <nav className="public-menu-links" aria-label={navigationLabel}>{children}</nav>
    </NavigationPopover>
  );
}

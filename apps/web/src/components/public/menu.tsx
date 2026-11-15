"use client";

import { lazy, Suspense, useState, type ReactNode } from "react";

const PublicMenuPopover = lazy(() => import("./menu-popover"));

export function PublicMenu({
  children,
  labels,
  preferences,
}: {
  children: ReactNode;
  labels: { navigation: string; openMenu: string; closeMenu: string };
  preferences: ReactNode;
}) {
  const [activated, setActivated] = useState(false);
  const renderTrigger = (open = false, loading = false) => (
    <button
      type="button"
      className="public-menu-toggle"
      aria-label={open ? labels.closeMenu : labels.openMenu}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-busy={loading || undefined}
      onClick={() => setActivated(true)}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" focusable="false">
        <path d={open ? "m6 6 12 12M6 18 18 6" : "M4 6h16M4 12h16M4 18h16"} />
      </svg>
    </button>
  );

  return (
    <div className="public-menu">
      {activated ? (
        <Suspense fallback={renderTrigger(false, true)}>
          <PublicMenuPopover navigationLabel={labels.navigation} renderTrigger={renderTrigger} preferences={preferences}>
            {children}
          </PublicMenuPopover>
        </Suspense>
      ) : renderTrigger()}
    </div>
  );
}

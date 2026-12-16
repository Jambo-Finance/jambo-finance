"use client";

import { ChevronDown } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import styles from "./article.module.css";

const NavigationPopover = lazy(() => import("@/components/controls/navigation-popover")
  .then(module => ({ default: module.NavigationPopover })));
const compactArticle = "(max-width: 700px)";

type SectionLink = { id: string; label: string };

function subscribeToFragment(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function focusSection(event: MouseEvent<HTMLAnchorElement>, id: string) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  document.getElementById(id)?.focus({ preventScroll: true });
}

export function ArticleContents({ label, sections }: { label: string; sections: SectionLink[] }) {
  const [activated, setActivated] = useState(false);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const dismissedByScroll = useRef(false);
  const currentHash = useSyncExternalStore(subscribeToFragment, () => window.location.hash, () => "");
  const currentId = currentHash ? currentHash.slice(1) : sections[0]?.id;

  useEffect(() => {
    if (!open) return;
    const compact = window.matchMedia(compactArticle);
    function dismissOnDesktop() {
      if (!compact.matches) setOpen(false);
    }
    function dismissOnPageScroll(event: Event) {
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      dismissedByScroll.current = true;
      setOpen(false);
    }

    compact.addEventListener("change", dismissOnDesktop);
    document.addEventListener("scroll", dismissOnPageScroll, { capture: true, passive: true });
    return () => {
      compact.removeEventListener("change", dismissOnDesktop);
      document.removeEventListener("scroll", dismissOnPageScroll, true);
    };
  }, [open]);

  const links = (
    <ol className={styles.contentsList}>
      {sections.map(({ id, label: sectionLabel }) => (
        <li key={id}>
          <a href={`#${id}`} aria-current={id === currentId ? "location" : undefined}
            onClick={event => focusSection(event, id)}>{sectionLabel}</a>
        </li>
      ))}
    </ol>
  );

  function renderTrigger(loading = false) {
    return (
      <button ref={trigger} type="button" className={styles.contentsToggle}
        aria-haspopup="dialog" aria-expanded={open} aria-busy={loading || undefined}
        onClick={() => {
          if (activated) return;
          setActivated(true);
          setOpen(true);
        }}>
        {label}
        <ChevronDown size={18} aria-hidden="true" />
      </button>
    );
  }

  return (
    <div className={styles.contents}>
      <nav className={styles.desktopContents} aria-label={label}>
        <h2>{label}</h2>
        {links}
      </nav>
      <div className={styles.mobileContents}>
        {activated ? (
          <Suspense fallback={renderTrigger(true)}>
            <NavigationPopover trigger={renderTrigger()} open={open} onOpenChange={setOpen}
              className={styles.contentsPanel} ref={panel} align="start" sideOffset={6} aria-label={label}
              onCloseAutoFocus={event => {
                if (!dismissedByScroll.current) return;
                dismissedByScroll.current = false;
                event.preventDefault();
                trigger.current?.focus({ preventScroll: true });
              }}>
              <nav aria-label={label}>{links}</nav>
            </NavigationPopover>
          </Suspense>
        ) : renderTrigger()}
      </div>
    </div>
  );
}

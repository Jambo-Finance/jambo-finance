"use client";

import { useEffect, useRef, type ReactNode } from "react";

export function PublicHeaderFrame({ appearance, children }: {
  appearance: "hero" | "surface";
  children: ReactNode;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  const header = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!marker.current || !header.current || !("IntersectionObserver" in window)) return;
    const element = header.current;
    const observer = new IntersectionObserver(([entry]) => {
      element.toggleAttribute("data-scrolled", entry.boundingClientRect.bottom <= 0);
    });
    observer.observe(marker.current);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <span aria-hidden="true" className="public-header-marker"><span ref={marker} /></span>
      <header ref={header} className="public-header" data-appearance={appearance}>{children}</header>
    </>
  );
}

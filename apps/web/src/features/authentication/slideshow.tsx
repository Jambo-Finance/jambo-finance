"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import Image from "next/image";
import { Button } from "@/components/controls/button";

const landscapeWidth = 960;
const slideshowPauseStorageKey = "jambo-finance-authentication-slideshow-paused";
const landscapes = [
  { id: "lewa-hills", height: 602, position: "50% 50%", mobilePosition: "47% 50%" },
  { id: "serengeti-giraffe", height: 640, position: "100% 50%", mobilePosition: "43% 45%" },
  { id: "tsavo-elephants", height: 618, position: "65% 50%", mobilePosition: "39% 50%" },
] as const;

type AuthenticationSlideshowProps = {
  labels: { pause: string; play: string };
};

function readPausedPreference() {
  if (typeof window === "undefined") return false;

  try {
    return window.localStorage.getItem(slideshowPauseStorageKey) === "true";
  } catch {
    return false;
  }
}

export function AuthenticationSlideshow({ labels }: AuthenticationSlideshowProps) {
  const backgroundRef = useRef<HTMLDivElement>(null);
  const [landscapeIndex, setLandscapeIndex] = useState(0);
  const [isPaused, setIsPaused] = useState(readPausedPreference);
  // The initial still/disabled Play markup matches regardless of the saved pause choice.
  const [reducedMotion, setReducedMotion] = useState(true);

  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    function updatePreference() {
      setReducedMotion(preference.matches);
    }

    updatePreference();
    preference.addEventListener("change", updatePreference);
    return () => preference.removeEventListener("change", updatePreference);
  }, []);

  useEffect(() => {
    const layout = backgroundRef.current?.closest(".authentication-layout");
    if (!layout || isPaused || reducedMotion) return;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    let isVisible = true;
    let pageActive = true;
    let disposed = false;

    function scheduleNextLandscape() {
      clearTimeout(timeout);
      const panelFocused = layout?.querySelector(".authentication-panel")?.contains(document.activeElement);
      if (disposed || !pageActive || !isVisible || document.hidden || panelFocused) return;

      timeout = setTimeout(() => {
        setLandscapeIndex((index) => (index + 1) % landscapes.length);
        scheduleNextLandscape();
      }, 9000);
    }

    function updateFocus() {
      // Wait until focusout/focusin have settled, including movement between fields.
      queueMicrotask(scheduleNextLandscape);
    }

    function suspendPage() {
      pageActive = false;
      clearTimeout(timeout);
    }

    function restorePage() {
      pageActive = true;
      scheduleNextLandscape();
    }

    const observer = new IntersectionObserver(([entry]) => {
      isVisible = entry.isIntersecting;
      scheduleNextLandscape();
    }, { threshold: .05 });

    observer.observe(layout);
    layout.addEventListener("focusin", updateFocus);
    layout.addEventListener("focusout", updateFocus);
    document.addEventListener("visibilitychange", scheduleNextLandscape);
    window.addEventListener("pagehide", suspendPage);
    window.addEventListener("pageshow", restorePage);
    scheduleNextLandscape();

    return () => {
      disposed = true;
      clearTimeout(timeout);
      observer.disconnect();
      layout.removeEventListener("focusin", updateFocus);
      layout.removeEventListener("focusout", updateFocus);
      document.removeEventListener("visibilitychange", scheduleNextLandscape);
      window.removeEventListener("pagehide", suspendPage);
      window.removeEventListener("pageshow", restorePage);
    };
  }, [isPaused, reducedMotion]);

  const playbackPaused = isPaused || reducedMotion;
  const playbackLabel = playbackPaused ? labels.play : labels.pause;

  function togglePlayback() {
    const nextPaused = !isPaused;
    setIsPaused(nextPaused);

    try {
      window.localStorage.setItem(slideshowPauseStorageKey, String(nextPaused));
    } catch {
      // Keep playback usable for this visit when the preference cannot be saved.
    }
  }

  return (
    <>
      <div ref={backgroundRef} className="authentication-background" aria-hidden="true">
        {landscapes.map((landscape, index) => (
          // Keep the approved source files; Next.js owns responsive delivery and optimization.
          // Cover can enlarge a landscape photo beyond the viewport's width.
          <Image
            key={landscape.id}
            src={`/images/authentication/${landscape.id}.jpg`}
            alt=""
            fill
            sizes={`max(100vw, ${Math.ceil(landscapeWidth / landscape.height * 100)}svh)`}
            loading={index === 0 ? "eager" : "lazy"}
            fetchPriority={index === 0 ? "high" : "auto"}
            decoding="async"
            className="authentication-photograph"
            data-current={index === landscapeIndex}
            style={{
              "--authentication-photo-position": landscape.position,
              "--authentication-photo-mobile-position": landscape.mobilePosition,
            } as CSSProperties}
          />
        ))}
      </div>
      <Button
        variant="secondary"
        size="icon"
        className="authentication-slideshow-toggle"
        aria-label={playbackLabel}
        title={playbackLabel}
        disabled={reducedMotion}
        onClick={togglePlayback}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d={playbackPaused ? "m8 5 11 7-11 7Z" : "M9 5v14M15 5v14"} />
        </svg>
      </Button>
    </>
  );
}

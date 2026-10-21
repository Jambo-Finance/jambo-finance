"use client";

import { useEffect, type RefObject } from "react";
import { bronzeGreetings, bronzePaintFrames, getBronzeWordPosition, type BronzeTheme } from "./greeting-data";

const cycleDuration = 6500;
const revealDuration = 1100;

/** Owns only the lettering animation. CSS and native images own appearance/loading. */
export function useGreetingAnimation(containerRef: RefObject<HTMLDivElement | null>, indexRef: RefObject<number>, theme: BronzeTheme, active: boolean) {
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !active) return;
    const image = container.querySelector<HTMLImageElement>("img");
    const primary = container.querySelector<SVGTextElement>("[data-jambo-finance-bronze-primary-word]");
    const incoming = container.querySelector<SVGTextElement>("[data-jambo-finance-bronze-incoming-word]");
    const wipe = container.querySelector<SVGPathElement>("[data-jambo-finance-bronze-wipe]");
    const primaryLayer = primary?.parentElement;
    const incomingLayer = incoming?.parentElement;
    if (!image || !primary || !incoming || !wipe || !primaryLayer || !incomingLayer) return;

    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    let disposed = false;
    let visible = false;
    let fontReady = false;
    let timer: number | undefined;
    let animations: Animation[] = [];

    function positionWord(element: SVGTextElement, index: number) {
      const word = bronzeGreetings[index];
      const position = getBronzeWordPosition(theme, index);
      element.setAttribute("x", String(position.x));
      element.setAttribute("y", String(position.y));
      element.setAttribute("font-size", String(position.fontSize));
      element.setAttribute("lang", word.language === "sw" ? "sw-TZ" : "en");
      element.textContent = word.phrase;
    }

    function settle() {
      for (const animation of animations) animation.cancel();
      animations = [];
      incomingLayer!.setAttribute("display", "none");
      primaryLayer!.style.opacity = "";
      positionWord(primary!, indexRef.current);
      container!.dataset.jamboFinanceBronzeGreeting = bronzeGreetings[indexRef.current].phrase;
    }

    function canAnimate() {
      return !disposed && fontReady && image!.complete && image!.naturalWidth > 0 && visible && !document.hidden && !reducedMotion.matches && typeof primaryLayer!.animate === "function";
    }

    function stop() {
      clearTimeout(timer);
      timer = undefined;
      settle();
      container!.dataset.jamboFinanceBronzeMotion = "paused";
    }

    function schedule() {
      if (timer !== undefined || !canAnimate()) return;
      container!.dataset.jamboFinanceBronzeMotion = "playing";
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!canAnimate()) return;
        const previous = indexRef.current;
        settle();
        indexRef.current = (previous + 1) % bronzeGreetings.length;
        positionWord(primary!, previous);
        positionWord(incoming!, indexRef.current);
        incomingLayer!.setAttribute("display", "inline");
        const edge = bronzePaintFrames[theme].width + 28;
        const options: KeyframeAnimationOptions = { duration: revealDuration, easing: "cubic-bezier(.35,0,.25,1)", fill: "forwards" };
        animations = [
          primaryLayer!.animate([{opacity: 1}, {opacity: .18, offset: .35}, {opacity: 0, offset: .65}, {opacity: 0}], options),
          wipe!.animate([{transform: `translateX(${-edge}px)`}, {transform: "translateX(0)"}], options),
        ];
        container!.dataset.jamboFinanceBronzeGreeting = bronzeGreetings[indexRef.current].phrase;
        void Promise.all(animations.map(animation => animation.finished)).then(() => { if (!disposed) settle(); }, () => {});
        schedule();
      }, cycleDuration);
    }

    function synchronize() {
      container!.dataset.jamboFinanceBronzeState = image!.complete && image!.naturalWidth > 0 && fontReady ? "ready" : "fallback";
      if (canAnimate()) schedule(); else stop();
    }

    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; synchronize(); });
    observer.observe(container);
    image.addEventListener("load", synchronize);
    image.addEventListener("error", synchronize);
    document.addEventListener("visibilitychange", synchronize);
    reducedMotion.addEventListener("change", synchronize);
    const fontFamily = getComputedStyle(primary).fontFamily;
    void document.fonts.load(`400 26px ${fontFamily}`, bronzeGreetings.map(word => word.phrase).join(" ")).then(fonts => {
      if (!disposed) { fontReady = fonts.length > 0; synchronize(); }
    }, () => { if (!disposed) synchronize(); });
    synchronize();

    return () => {
      disposed = true;
      stop();
      observer.disconnect();
      image.removeEventListener("load", synchronize);
      image.removeEventListener("error", synchronize);
      document.removeEventListener("visibilitychange", synchronize);
      reducedMotion.removeEventListener("change", synchronize);
    };
  }, [active, containerRef, indexRef, theme]);
}

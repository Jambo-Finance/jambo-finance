"use client";

import { useEffect, useRef, type ReactNode } from "react";

type Scene = {
  element: HTMLElement;
  details: Element[];
  previousDistance: number;
  armed: boolean;
  prepared: boolean;
  epoch: number;
  animations: Animation[];
};

const crossesMiddle = (previous: number, current: number) =>
  (previous > 0 && current <= 0) || (previous < 0 && current >= 0);

export function JourneyMotion({ children }: { children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !("IntersectionObserver" in window)
      || typeof Element.prototype.animate !== "function") return;

    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let disposed = false;
    const scenes: Scene[] = [...root.querySelectorAll<HTMLElement>("[data-journey-scene]")]
      .map(element => ({
        element,
        details: [...element.querySelectorAll("[data-journey-detail]")],
        previousDistance: 0,
        armed: false,
        prepared: false,
        epoch: 0,
        animations: [],
      }));
    const sceneByElement = new Map(scenes.map(scene => [scene.element, scene]));
    const canMove = () => !disposed && !document.hidden && !reducedMotion.matches;
    const assetsReady = (scene: Scene) => scene.element.dataset.journeyAssets === "ready";

    function readScene(scene: Scene) {
      const box = scene.element.getBoundingClientRect();
      return {
        visible: box.right > 0 && box.left < innerWidth
          && box.bottom > 0 && box.top < innerHeight,
        distance: box.top + box.height / 2 - innerHeight / 2,
      };
    }

    function settle(scene: Scene) {
      scene.epoch += 1;
      scene.animations.forEach(animation => animation.cancel());
      scene.animations = [];
      scene.prepared = false;
      scene.element.dataset.journeyMotion = "settled";
    }

    function prepare(scene: Scene) {
      if (scene.armed && assetsReady(scene) && scene.details.length && canMove()) {
        scene.prepared = true;
        scene.element.dataset.journeyMotion = "ready";
      }
    }

    function play(scene: Scene) {
      if (!canMove() || !assetsReady(scene) || !scene.armed || !scene.prepared) return;
      settle(scene);
      scene.armed = false;
      scene.element.dataset.journeyMotion = "playing";
      const epoch = scene.epoch;
      const finished: Promise<Animation | undefined>[] = [];
      try {
        scene.details.forEach((detail, index) => {
          const animation = detail.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: /^(arrow|upload-path)$/.test(detail.getAttribute("data-journey-detail") ?? "") ? 1200 : 1100,
            delay: index * 200,
            easing: "cubic-bezier(.22,1,.36,1)",
            fill: "both",
          });
          scene.animations.push(animation);
          finished.push(animation.finished.catch(() => undefined));
        });
        // Cancellation rejects finished. An epoch also excludes the old completion
        // when a scene departs, changes appearance, or is disposed mid-sequence.
        Promise.all(finished)
          .then(() => {
            if (!disposed && scene.epoch === epoch) settle(scene);
          });
      } catch {
        settle(scene);
      }
    }

    function check() {
      frame = 0;
      if (!canMove()) return;
      // Read stable artwork boxes together; the detail effects never move them.
      const readings = scenes.map(scene => ({ scene, ...readScene(scene) }));
      for (const { scene, visible, distance } of readings) {
        if (!assetsReady(scene)) {
          if (scene.element.dataset.journeyMotion !== "settled") settle(scene);
          scene.armed = false;
        } else if (!visible) {
          if (scene.animations.length) settle(scene);
          scene.armed = true;
          if (!scene.prepared) prepare(scene);
        } else if (scene.armed
          && (crossesMiddle(scene.previousDistance, distance) || Math.abs(distance) <= 1)) {
          play(scene);
        }
        scene.previousDistance = distance;
      }
    }

    function schedule() {
      if (!frame && canMove()) frame = requestAnimationFrame(check);
    }

    function resetScene(scene: Scene) {
      const reading = readScene(scene);
      settle(scene);
      // The artwork attaches its small tiles only after the native still loads.
      scene.details = [...scene.element.querySelectorAll("[data-journey-detail]")];
      scene.previousDistance = reading.distance;
      // Never erase an already-visible still when optional tiles arrive late.
      scene.armed = !reading.visible;
      if (scene.armed) prepare(scene);
    }

    function reset() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      scenes.forEach(resetScene);
      schedule();
    }

    function assetsChanged(event: Event) {
      const element = event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-journey-scene]") : null;
      const scene = element && sceneByElement.get(element);
      if (scene) {
        resetScene(scene);
        schedule();
      }
    }

    const observer = new IntersectionObserver(schedule, { threshold: 0 });
    scenes.forEach(scene => observer.observe(scene.element));
    const appearance = new MutationObserver(reset);
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", reset, { passive: true });
    document.addEventListener("visibilitychange", reset);
    reducedMotion.addEventListener("change", reset);
    root.addEventListener("journey:assets-ready", assetsChanged);
    reset();

    return () => {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      appearance.disconnect();
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", reset);
      document.removeEventListener("visibilitychange", reset);
      reducedMotion.removeEventListener("change", reset);
      root.removeEventListener("journey:assets-ready", assetsChanged);
      scenes.forEach(settle);
    };
  }, []);

  return <div ref={rootRef} className="journey-motion">{children}</div>;
}

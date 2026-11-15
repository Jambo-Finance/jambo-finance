"use client";

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { journeyArtwork, type JourneyScene } from "./artwork-data";

type JourneyArtworkProps = {
  scene: JourneyScene;
  sizes: string;
  sources: { avif: string; webp: string };
};

export function JourneyArtwork({ scene, sizes, sources }: JourneyArtworkProps) {
  const root = useRef<HTMLDivElement>(null);
  const identifier = useId().replaceAll(":", "");
  const prefix = `journey-${scene}-${identifier}`;
  const { size: [width, height], patch: [left, top, patchWidth, patchHeight], details } = journeyArtwork[scene];
  const aspectRatio = `${width} / ${height}`;
  const eraseArrow = scene === "documents";
  const [loaded, setLoaded] = useState({ still: false, clean: false, detail: false });
  const [failed, setFailed] = useState(false);
  const [useOriginal, setUseOriginal] = useState(false);
  const assets = failed ? "unavailable" : loaded.still && loaded.clean && loaded.detail ? "ready" : "loading";
  const markLoaded = useCallback((part: keyof typeof loaded) => {
    setLoaded(current => current[part] ? current : { ...current, [part]: true });
  }, []);

  const showWebpFallback = useCallback(() => {
    setFailed(true);
    setUseOriginal(true);
  }, []);
  const checkStill = useCallback((image: HTMLImageElement | null) => {
    // The still may have loaded or failed before React attached its handlers.
    if (!image?.complete || !image.currentSrc) return;
    if (!image.naturalWidth) {
      showWebpFallback();
      return;
    }
    void image.decode().catch(() => undefined).then(() => {
      if (image.isConnected && image.naturalWidth) markLoaded("still");
    });
  }, [markLoaded, showWebpFallback]);

  useEffect(() => {
    if (assets !== "loading") root.current?.dispatchEvent(new Event("journey:assets-ready", { bubbles: true }));
  }, [assets]);

  const contour = (maskId: string, paths: readonly { readonly path: string }[]) => (
    <mask key={maskId} id={maskId} maskUnits="userSpaceOnUse" x={left} y={top} width={patchWidth} height={patchHeight} style={{ maskType: "luminance" }}>
      <g filter={eraseArrow ? undefined : `url(#${prefix}-edge)`}>
        {paths.map(({ path }) => <path key={path} d={path} fill="white" stroke="white" strokeWidth={eraseArrow ? 18 : 0} />)}
      </g>
    </mask>
  );

  return (
    <div
      ref={root}
      className="journey-artwork"
      data-journey-scene={scene}
      data-journey-motion="settled"
      data-journey-assets={assets}
      aria-hidden="true"
      style={{ aspectRatio, "--journey-artwork-mask": `url(#${prefix}-still)` } as CSSProperties}
    >
      <picture>
        {!useOriginal && <source type="image/avif" srcSet={sources.avif} sizes={sizes} />}
        <source type="image/webp" srcSet={sources.webp} sizes={sizes} />
        <img
          className="journey-artwork-source"
          data-journey-erase={eraseArrow ? "" : undefined}
          src={`/images/journey/sage-${scene}-1280.webp`}
          style={{ aspectRatio, color: "transparent" }}
          width={width} height={height} alt="" loading="lazy" decoding="async" fetchPriority="low"
          ref={checkStill}
          onLoad={event => checkStill(event.currentTarget)}
          onError={showWebpFallback}
        />
      </picture>
      {loaded.still && !failed && (
        <svg className="journey-artwork-overlay" viewBox={`0 0 ${width} ${height}`} focusable="false">
          <defs>
            <image id={`${prefix}-clean`} x={left} y={top} width={patchWidth} height={patchHeight} href={`/images/journey/sage-${scene}-clean.webp`} onLoad={() => markLoaded("clean")} onError={() => setFailed(true)} />
            <image id={`${prefix}-detail`} x={left} y={top} width={patchWidth} height={patchHeight} href={`/images/journey/sage-${scene}-detail.webp`} onLoad={() => markLoaded("detail")} onError={() => setFailed(true)} />
            <filter id={`${prefix}-edge`} x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="1.25" /></filter>
            {contour(`${prefix}-patch`, details)}
            {details.map((detail, index) => contour(`${prefix}-${index}`, [detail]))}
            {eraseArrow && (
              <mask id={`${prefix}-still`} maskUnits="objectBoundingBox" maskContentUnits="objectBoundingBox" x="0" y="0" width="1" height="1" style={{ maskType: "luminance" }}>
                <rect width="1" height="1" fill="white" />
                <g transform={`scale(${1 / width} ${1 / height})`}>
                  {details.map(detail => <path key={detail.name} d={detail.path} fill="black" stroke="black" strokeWidth="18" />)}
                </g>
              </mask>
            )}
          </defs>
          <g className="journey-artwork-patch" opacity="0" mask={`url(#${prefix}-patch)`}><use href={`#${prefix}-clean`} /></g>
          {details.map((detail, index) => (
            <g key={detail.name} mask={`url(#${prefix}-${index})`}>
              <g data-journey-detail={detail.name} opacity="0"><use href={`#${prefix}-detail`} /></g>
            </g>
          ))}
        </svg>
      )}
    </div>
  );
}

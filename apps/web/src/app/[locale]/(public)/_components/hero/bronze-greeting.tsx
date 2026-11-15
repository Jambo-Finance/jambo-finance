"use client";

import { useId, useRef, useState, type RefObject } from "react";
import { useTheme } from "next-themes";
import { getBronzeRevealPath, getBronzeWordPosition, bronzeGreetings, bronzePaintFrames, type BronzeTheme } from "./greeting-data";
import { bronzeImageSizes, getBronzeImageSource, getBronzeImageSourceSet } from "./bronze-image-sources";
import { useGreetingAnimation } from "./use-greeting-animation";

function BronzeAppearance({ theme, active, greetingIndex }: { theme: BronzeTheme; active: boolean; greetingIndex: RefObject<number> }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [useWebpFallback, setUseWebpFallback] = useState(false);
  const showWebpFallback = () => setUseWebpFallback(true);
  const identifier = useId().replaceAll(":", "");
  const revealIdentifier = `bronze-reveal-${identifier}`;
  const featherIdentifier = `bronze-feather-${identifier}`;
  const insetIdentifier = `bronze-inset-${identifier}`;
  const frame = bronzePaintFrames[theme];
  const position = getBronzeWordPosition(theme, 0);
  useGreetingAnimation(containerRef, greetingIndex, theme, active);

  return (
    <div ref={containerRef} aria-hidden="true" data-theme={theme} data-jambo-finance-bronze-state="static" className="jambo-finance-bronze-scene">
      <div data-jambo-finance-bronze-object="" className="jambo-finance-bronze-object">
        <picture>
          {!useWebpFallback && <source type="image/avif" sizes={bronzeImageSizes[theme]} srcSet={getBronzeImageSourceSet(theme, "avif")} />}
          <source type="image/webp" sizes={bronzeImageSizes[theme]} srcSet={getBronzeImageSourceSet(theme, "webp")} />
          <img
            data-jambo-finance-bronze-image=""
            src={getBronzeImageSource(theme)}
            width={1254} height={627} alt="" loading="lazy" decoding="async" fetchPriority="low"
            style={{ color: "transparent" }}
            ref={image => { if (image?.complete && !image.naturalWidth && image.currentSrc) showWebpFallback(); }}
            onError={showWebpFallback}
            className="jambo-finance-bronze-image"
          />
        </picture>
        <svg
          data-jambo-finance-bronze-lettering=""
          className="jambo-finance-bronze-lettering"
          viewBox={`0 0 ${frame.width} ${frame.height}`}
          focusable="false"
        >
          <defs>
            <linearGradient id={featherIdentifier}>
              <stop offset=".88" stopColor="white" /><stop offset="1" stopColor="white" stopOpacity="0" />
            </linearGradient>
            <mask id={revealIdentifier} maskUnits="userSpaceOnUse" x="-4" y="-4" width={frame.width + 32} height={frame.height + 8}>
              <path data-jambo-finance-bronze-wipe="" fill={`url(#${featherIdentifier})`} d={getBronzeRevealPath(theme)} />
            </mask>
            <filter id={insetIdentifier} x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
              <feOffset in="SourceAlpha" dy=".18" result="offset-alpha" />
              <feComposite in="SourceAlpha" in2="offset-alpha" operator="out" result="upper-inner-edge" />
              <feFlood floodColor="#483629" floodOpacity=".22" />
              <feComposite in2="upper-inner-edge" operator="in" />
              <feMerge><feMergeNode in="SourceGraphic" /><feMergeNode /></feMerge>
            </filter>
          </defs>
          <g filter={`url(#${insetIdentifier})`}>
            <text
              data-jambo-finance-bronze-primary-word=""
              x={position.x} y={position.y} fontSize={position.fontSize}
            >{bronzeGreetings[0].phrase}</text>
          </g>
          <g display="none" mask={`url(#${revealIdentifier})`} filter={`url(#${insetIdentifier})`}>
            <text data-jambo-finance-bronze-incoming-word="" />
          </g>
        </svg>
      </div>
    </div>
  );
}

export function BronzeGreeting() {
  const { resolvedTheme } = useTheme();
  const greetingIndex = useRef(0);
  return <>{(["light", "dark"] as const).map(theme => (
    <BronzeAppearance key={theme} theme={theme} greetingIndex={greetingIndex} active={theme === (resolvedTheme ?? "light")} />
  ))}</>;
}

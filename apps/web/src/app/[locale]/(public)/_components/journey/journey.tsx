import { getImageProps } from "next/image";
import type { CSSProperties } from "react";
import { JourneyArtwork } from "./artwork";
import { JourneyMotion } from "./motion";
import { journeyArtwork, type JourneyScene } from "./artwork-data";

export type JourneySteps = Record<JourneyScene, { heading: string; copy: string }>;

const scenes = [
  { scene: "register", quality: 95 },
  { scene: "verify", quality: 90 },
  { scene: "situation", quality: 100 },
  { scene: "documents", quality: 95 },
] as const;

const artworkWidths = [480, 640, 880, 1280] as const;

function artworkSources(scene: JourneyScene, quality: number) {
  const [width, height] = journeyArtwork[scene].size;
  // Encode each approved size directly: resizing the largest input lost more detail.
  const avif = artworkWidths.map(preparedWidth => {
    const { props } = getImageProps({
      src: `/images/journey/sage-${scene}-${preparedWidth}.avif`,
      width: preparedWidth,
      height: Math.round(preparedWidth * height / width),
      quality,
      alt: "",
    });
    return `${props.src} ${preparedWidth}w`;
  }).join(", ");
  const webp = artworkWidths.map(width => `/images/journey/sage-${scene}-${width}.webp ${width}w`).join(", ");
  return { avif, webp };
}

function artworkSizes(scene: JourneyScene) {
  const [width, height] = journeyArtwork[scene].size;
  const ratio = width / height;
  const gutter = "clamp(1.25rem, 4vw, 2.75rem)";
  const desktopArtworkShare = .88 / (1 + .88);
  // Match the container, panel padding, gaps and artwork height caps in journey.css.
  return [
    `(max-width: 355px) min(${13.75 * ratio}rem, calc(100vw - 2rem - 3.25rem))`,
    `(max-width: 650px) min(${13.75 * ratio}rem, calc(100vw - 2.5rem - 3.25rem))`,
    `(max-width: 1000px) min(${12.5 * ratio}rem, calc((100vw - 2 * ${gutter} - 1.125rem) * .5 - 3.375rem))`,
    `min(${13.4375 * ratio}rem, calc((min(73.75rem, calc(100vw - 2 * ${gutter})) * .5 - 4.75rem) * ${desktopArtworkShare}))`,
  ].join(", ");
}

export function Journey({ heading, steps }: { heading: string; steps: JourneySteps }) {
  return (
    <section className="journey" aria-labelledby="welcome-journey-heading">
      <h3 id="welcome-journey-heading" className="journey-heading">{heading}</h3>
      <JourneyMotion>
        <ol className="journey-track" role="list">
          {scenes.map(({ scene, quality }) => (
            <li
              key={scene}
              className="journey-panel"
              data-journey-panel={scene}
              style={{ "--journey-artwork-ratio": journeyArtwork[scene].size[0] / journeyArtwork[scene].size[1] } as CSSProperties}
            >
              <div className="journey-explanation">
                <h4>{steps[scene].heading}</h4>
                <p>{steps[scene].copy}</p>
              </div>
              <JourneyArtwork scene={scene} sizes={artworkSizes(scene)} sources={artworkSources(scene, quality)} />
            </li>
          ))}
        </ol>
      </JourneyMotion>
    </section>
  );
}

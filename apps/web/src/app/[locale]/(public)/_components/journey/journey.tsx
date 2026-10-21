import { getImageProps } from "next/image";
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

// Match the gutters, split proportions and 40rem cap in journey.css.
const phoneSizes = "(max-width: 355px) calc(100vw - 2rem), (max-width: 650px) calc(100vw - 2.75rem)";
const splitSizes = (share: number) => [
  phoneSizes,
  `(max-width: 820px) calc((100vw - 5.625rem) * ${share})`,
  `(max-width: 850px) calc((100vw - 6.125rem) * ${share})`,
  `min(40rem, calc((100vw - clamp(2.75rem, 9vw, 7rem) - 2.125rem) * ${share}))`,
].join(", ");

const artworkSizes: Record<JourneyScene, string> = {
  register: splitSizes(.57),
  verify: splitSizes(.54),
  situation: splitSizes(.57),
  documents: splitSizes(.57),
};

export function Journey({ heading, steps }: { heading: string; steps: JourneySteps }) {
  return (
    <section className="journey" aria-labelledby="welcome-journey-heading">
      <h3 id="welcome-journey-heading" className="journey-heading">{heading}</h3>
      <JourneyMotion>
        <ol className="journey-track" role="list">
          {scenes.map(({ scene, quality }) => (
            <li key={scene} className="journey-panel" data-journey-panel={scene}>
              <div className="journey-explanation">
                <h4>{steps[scene].heading}</h4>
                <p>{steps[scene].copy}</p>
              </div>
              <JourneyArtwork scene={scene} sizes={artworkSizes[scene]} sources={artworkSources(scene, quality)} />
            </li>
          ))}
        </ol>
      </JourneyMotion>
    </section>
  );
}

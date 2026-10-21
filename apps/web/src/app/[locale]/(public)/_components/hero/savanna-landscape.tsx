import { getSavannaImageSources } from "./savanna-image-sources";

export function SavannaLandscape() {
  return (
    <>
      {(["day", "night"] as const).map((appearance) => {
        const { phone, compactLandscape, landscape, fallback } =
          getSavannaImageSources(appearance);

        return (
          <picture
            key={appearance}
            data-jambo-finance-hero-photograph=""
            data-appearance={appearance}
          >
            <source
              media="(max-width: 450px)"
              type="image/avif"
              sizes={phone.sizes}
              srcSet={phone.avif}
            />
            <source
              media="(max-width: 450px)"
              type="image/webp"
              sizes={phone.sizes}
              srcSet={phone.webp}
            />
            <source
              media="(max-width: 1000px)"
              type="image/avif"
              sizes={compactLandscape.sizes}
              srcSet={compactLandscape.avif}
            />
            <source
              media="(max-width: 1000px)"
              type="image/webp"
              sizes={compactLandscape.sizes}
              srcSet={compactLandscape.webp}
            />
            <source type="image/avif" sizes={landscape.sizes} srcSet={landscape.avif} />
            <source type="image/webp" sizes={landscape.sizes} srcSet={landscape.webp} />
            {/* Lazy loading lets the browser defer the hidden theme; priority stays high. */}
            <img
              {...fallback}
              className="absolute inset-0 size-full object-cover object-center"
            />
          </picture>
        );
      })}
    </>
  );
}

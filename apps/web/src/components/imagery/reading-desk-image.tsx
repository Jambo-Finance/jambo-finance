import { getImageProps } from "next/image";

const crops = [
  {
    name: "phone",
    media: "(max-width: 650px)",
    width: 800,
    height: 600,
    sources: [
      { src: "/images/journey/warm-home-phone-480", width: 480 },
      { src: "/images/blog/reading-desk-phone-640", width: 640 },
      { src: "/images/journey/warm-home-phone-800", width: 800 },
    ],
  },
  {
    name: "wide",
    media: undefined,
    width: 768,
    height: 960,
    sources: [384, 480, 768].map(width => ({ src: `/images/blog/reading-desk-wide-${width}`, width })),
  },
] as const;

export function ReadingDeskImage({ alt, className, sizes }: { alt: string; className?: string; sizes: string }) {
  const { props } = getImageProps({
    src: "/images/blog/reading-desk-wide-768.webp",
    width: 768,
    height: 960,
    alt,
    unoptimized: true,
    loading: "eager",
    fetchPriority: "high",
  });

  return (
    <picture className={className}>
      {crops.flatMap(({ name, media, sources, width, height }) =>
        (["avif", "webp"] as const).map(format => (
          <source
            key={`${name}-${format}`}
            media={media}
            type={`image/${format}`}
            srcSet={sources.map(source => `${source.src}.${format} ${source.width}w`).join(", ")}
            sizes={sizes}
            width={width}
            height={height}
          />
        ))
      )}
      <img {...props} />
    </picture>
  );
}

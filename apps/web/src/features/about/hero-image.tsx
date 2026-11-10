import { getImageProps } from "next/image";

// Next's art-direction API optimizes the actual phone and desktop crops.
// One picture lets the browser request the matching crop before hydration.
export function AboutHeroImage({ alt, className, sizes }: {
  alt: string;
  className?: string;
  sizes: string;
}) {
  const common = { alt, sizes, quality: 90, loading: "eager" as const, fetchPriority: "high" as const };
  const { props: { srcSet: wide } } = getImageProps({
    ...common, src: "/images/about/conversation-wide.png", width: 960, height: 576,
  });
  const { props } = getImageProps({
    ...common, src: "/images/about/conversation-phone.png", width: 960, height: 540,
  });

  return (
    <picture className={className}>
      <source media="(min-width: 601px)" srcSet={wide} sizes={sizes} width={960} height={576} />
      {/* Documented getImageProps art direction retains Next optimization. */}
      <img {...props} />
    </picture>
  );
}

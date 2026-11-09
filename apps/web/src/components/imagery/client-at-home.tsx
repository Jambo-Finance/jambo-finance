import { getImageProps, type ImageProps } from "next/image";

type ClientAtHomeImageProps = Pick<
  ImageProps,
  "alt" | "sizes" | "className" | "loading" | "fetchPriority"
>;

export function ClientAtHomeImage({
  alt,
  sizes = "(min-width: 1000px) 50vw, calc(100vw - 40px)",
  className = "warm-home-photograph",
  loading = "lazy",
  fetchPriority = "low",
}: ClientAtHomeImageProps) {
  const sourceSet = (appearance: "phone" | "desktop", format: "avif" | "webp") =>
    (appearance === "phone" ? [480, 800] : [960, 1440]).map(width =>
      `/images/journey/warm-home-${appearance}-${width}.${format} ${width}w`).join(", ");
  const { props: fallback } = getImageProps({
    src: "/images/journey/warm-home-desktop-1440.webp",
    width: 1440,
    height: 960,
    alt,
    unoptimized: true,
    loading,
    fetchPriority,
    decoding: "async",
  });

  return (
    <picture className={className}>
      <source
        media="(max-width: 650px)"
        type="image/avif"
        srcSet={sourceSet("phone", "avif")}
        sizes={sizes}
        width={800}
        height={600}
      />
      <source media="(max-width: 650px)" type="image/webp" srcSet={sourceSet("phone", "webp")} sizes={sizes} width={800} height={600} />
      <source type="image/avif" srcSet={sourceSet("desktop", "avif")} sizes={sizes} />
      <source type="image/webp" srcSet={sourceSet("desktop", "webp")} sizes={sizes} />
      <img {...fallback} />
    </picture>
  );
}

import { getImageProps } from "next/image";

// Cover framing paints beyond the viewport: 685px/735px landscape hero heights.
const heroPhotographSizes =
  "(max-width: 900px) max(100vw, 1218px), max(100vw, 1307px)";

export function getSavannaImageSources(appearance: "day" | "night") {
  const sourceSet = (widths: readonly number[], format: "avif" | "webp", phone = false) =>
    widths.map(width => `/images/jambo-finance-hero-${appearance}-${phone ? "phone-" : ""}${width}.${format} ${width}w`).join(", ");

  return {
    phone: {
      avif: sourceSet([512, 800, 922], "avif", true),
      webp: sourceSet([512, 800, 922], "webp", true),
      sizes: "642px",
    },
    compactLandscape: {
      avif: sourceSet([960], "avif"),
      webp: sourceSet([960], "webp"),
      sizes: heroPhotographSizes,
    },
    landscape: {
      avif: sourceSet([960, 1280, 1672], "avif"),
      webp: sourceSet([960, 1280, 1672], "webp"),
      sizes: heroPhotographSizes,
    },
    fallback: getImageProps({
      src: `/images/jambo-finance-hero-${appearance}-1672.webp`,
      width: 1672,
      height: 941,
      alt: "",
      unoptimized: true,
      loading: "lazy",
      fetchPriority: "high",
      decoding: "async",
    }).props,
  };
}

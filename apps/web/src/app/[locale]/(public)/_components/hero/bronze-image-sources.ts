import type { BronzeTheme } from "./greeting-data";

// Selected A artwork wrapper: 42vw desktop, 46vw tablet, 92% of the phone
// content width (capped at 26.25rem). Day registration enlarges its bitmap by 2.06%.
export const bronzeImageSizes = {
  light: "(max-width:355px) calc(93.895288vw - 1.877906rem), (max-width:650px) min(26.790775rem, calc(93.895288vw - 2.58212rem)), (max-width:900px) 46.947644vw, 42.86524vw",
  dark: "(max-width:355px) calc(92vw - 1.84rem), (max-width:650px) min(26.25rem, calc(92vw - 2.53rem)), (max-width:900px) 46vw, 42vw",
} as const;

export function getBronzeImageSource(theme: BronzeTheme) {
  return `/images/jambo-finance-bronze-marker-${theme === "dark" ? "night" : "day-contact"}-1254.webp`;
}

export function getBronzeImageSourceSet(theme: BronzeTheme, format: "avif" | "webp") {
  const widths = theme === "dark" ? [512, 560, 628, 960, 1254] : [512, 628, 800, 960, 1254];
  const appearance = theme === "dark" ? "night" : "day-contact";
  return widths.map(width => `/images/jambo-finance-bronze-marker-${appearance}-${width}.${format} ${width}w`).join(", ");
}


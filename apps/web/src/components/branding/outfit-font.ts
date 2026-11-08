import localFont from "next/font/local";

// One declared source supplies the regular locale layout and root missing page.
export const outfitFont = localFont({
  src: "../../fonts/outfit-variable.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-jambo-finance-sans",
});

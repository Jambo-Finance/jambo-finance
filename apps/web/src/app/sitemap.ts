import type { MetadataRoute } from "next";
import { publicSiteOrigin } from "@/components/public/page-alternates";
import { routing } from "@/localization/routing";

// List approved public pages explicitly so previews and private routes stay out.
const indexablePaths = ["", "/about", "/help"] as const;

export default function sitemap(): MetadataRoute.Sitemap {
  return routing.locales.flatMap((locale) =>
    indexablePaths.map((path) => ({ url: new URL(`/${locale}${path}`, publicSiteOrigin).href })),
  );
}

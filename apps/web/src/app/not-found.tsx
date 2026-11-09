import type { Metadata } from "next";
import { RootNotFoundProviders } from "@/components/error-pages/root-not-found-providers";
import { outfitFont } from "@/components/branding/outfit-font";
import { NotFoundContent } from "@/components/error-pages/not-found-content";
import { getNotFoundMetadata } from "@/components/error-pages/error-metadata";
import "./globals.css";

export const metadata: Metadata = getNotFoundMetadata("en");

export default function RootNotFound() {
  // Next supplies its default document here; this is a separate healthy tree.
  return <div className={outfitFont.variable} lang="en">
    <RootNotFoundProviders>
      <NotFoundContent locale="en" />
    </RootNotFoundProviders>
  </div>;
}

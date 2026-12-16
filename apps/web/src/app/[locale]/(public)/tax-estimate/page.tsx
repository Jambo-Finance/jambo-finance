import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { notFound } from "next/navigation";
import { getPublicPageAlternates } from "@/components/public/page-alternates";
import { getPublicTaxEstimateMessages } from "@/features/public-tax-estimate/messages";
import { PublicTaxEstimatePage } from "@/features/public-tax-estimate/page";
import { routing } from "@/localization/routing";

type EstimatePageProps = PageProps<"/[locale]/tax-estimate">;

async function readLocale(params: EstimatePageProps["params"]) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return locale;
}

export async function generateMetadata({ params }: EstimatePageProps): Promise<Metadata> {
  const locale = await readLocale(params);
  const { title, description } = getPublicTaxEstimateMessages(locale).Metadata;
  return {
    title, description,
    alternates: getPublicPageAlternates(locale, "tax-estimate"),
    robots: { index: false, follow: true },
  };
}

export default async function EstimateRoute({ params }: EstimatePageProps) {
  return <PublicTaxEstimatePage locale={await readLocale(params)} />;
}

// Development-only fixture for the shared frame. No account operations run here.
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { AuthenticationHeader } from "@/features/authentication/header";
import { AuthenticationLayout } from "@/features/authentication/layout";
import type { Locale } from "@/localization/routing";

export const metadata = { robots: { index: false, follow: false } };

export default async function SlideshowPreview({ params, searchParams }: {
  params: Promise<{ locale: Locale }>;
  searchParams: Promise<{ width?: string }>;
}) {
  if (process.env.NODE_ENV !== "development") notFound();
  const { locale } = await params;
  const { width } = await searchParams;
  const inlineSize = ["320", "360", "390", "860"].includes(width ?? "") ? `${width}px` : "100%";
  const [t, shared, navigation, theme] = await Promise.all([
    getTranslations({ locale, namespace: "Authentication.Preview" }),
    getTranslations({ locale, namespace: "Authentication" }),
    getTranslations({ locale, namespace: "LocaleNavigation" }),
    getTranslations({ locale, namespace: "ThemeSwitch" }),
  ]);

  return (
    <div style={{ inlineSize, maxInlineSize: "100%", marginInline: "auto" }}>
      <AuthenticationLayout
        header={
          <AuthenticationHeader locale={locale} labels={{
            home: navigation("home"),
            language: navigation("label"),
            toNight: theme("toNight"),
            toDay: theme("toDay"),
          }} />
        }
        introductionHeading={t("introductionHeading")}
        introductionDescription={t("introductionDescription")}
        skipToContentLabel={shared("skipToContent")}
        contentLabel={t("heading")}
      >
        <h1 className="text-2xl leading-tight font-medium">{t("heading")}</h1>
        <p className="mt-4 mb-6">{t("description")}</p>
        <label htmlFor="slideshow-focus-check">{t("draftLabel")}</label>
        <input
          id="slideshow-focus-check"
          aria-describedby="slideshow-focus-hint"
          className="my-4 block w-full border border-current bg-transparent p-3"
        />
        <p id="slideshow-focus-hint" className="text-sm">{t("draftHint")}</p>
      </AuthenticationLayout>
    </div>
  );
}

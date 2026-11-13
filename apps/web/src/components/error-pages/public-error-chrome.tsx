import { PublicHeader } from "@/components/public/header";
import { PublicFooter } from "@/components/public/footer";
import { getPublicLabels } from "@/components/public/labels";
import type { Locale } from "@/localization/routing";

export default function PublicErrorChrome({ locale, slot }: {
  locale: Locale;
  slot: "header" | "footer";
}) {
  const labels = getPublicLabels(locale);
  const homeHref = `/${locale}`;
  if (slot === "footer") return <PublicFooter labels={labels.footer} currentLocale={locale}
    homeLabel={labels.header.home} navigation={labels.navigation} homeHref={homeHref} />;

  return <>
    <a className="jambo-finance-skip-navigation sr-only z-50 rounded-md bg-background text-foreground focus:outline-2 focus:outline-offset-2 focus:outline-ring" href="#error-page-heading">
      {labels.footer.Accessibility.skipToContent}
    </a>
    <PublicHeader currentLocale={locale} labels={labels.header} appearance="surface" howItWorksHref={`${homeHref}#welcome-begin`} />
  </>;
}

import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { notFound } from "next/navigation";
import { ReadingDeskImage } from "@/components/imagery/reading-desk-image";
import { PublicFooter } from "@/components/public/footer";
import { PublicHeader } from "@/components/public/header";
import { getPublicLabels } from "@/components/public/labels";
import { Link } from "@/localization/navigation";
import { routing } from "@/localization/routing";
import { getBlogMessages } from "./messages";
import styles from "./page.module.css";

const heroSizes = [
  "(max-width: 355px) calc(100vw - 2rem)",
  "(max-width: 650px) calc(100vw - 2.5rem)",
  "(max-width: 850px) 34.96vw",
  "(max-width: 1100px) 33.12vw",
  "min(424.8px, calc(36vw - 31.68px))",
].join(", ");

async function getPageContent(params: PageProps<"/[locale]/blog">["params"]) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return { locale, messages: await getBlogMessages(locale) };
}

export async function generateMetadata({ params }: PageProps<"/[locale]/blog">): Promise<Metadata> {
  const { locale, messages } = await getPageContent(params);
  const { title, description } = messages.Metadata;
  const image = {
    url: locale === "sw" ? "/images/blog-social-preview.sw.jpg" : "/images/blog-social-preview.jpg",
    width: 1200,
    height: 630,
    type: "image/jpeg",
    alt: messages.Metadata.socialImageAlt,
  };

  return {
    title,
    description,
    alternates: {
      canonical: `/${locale}/blog`,
      languages: { en: "/en/blog", "sw-TZ": "/sw/blog" },
    },
    openGraph: { type: "website", siteName: "Jambo Finance", url: `/${locale}/blog`, title, description, images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

export default async function BlogPage({ params }: PageProps<"/[locale]/blog">) {
  const { locale, messages } = await getPageContent(params);
  const labels = getPublicLabels(locale);

  return (
    <div className={`public-page ${styles.page}`}>
      <a className="jambo-finance-skip-navigation sr-only z-50 rounded-md bg-background text-foreground focus:outline-2 focus:outline-offset-2 focus:outline-ring" href="#blog-heading">
        {labels.footer.Accessibility.skipToContent}
      </a>
      <PublicHeader currentLocale={locale} currentPage="blog" labels={labels.header} appearance="surface" howItWorksHref={`/${locale}#welcome-begin`} />
      <main className={styles.readingDesk} aria-labelledby="blog-heading">
        <div className={styles.copy}>
          <h1 id="blog-heading" tabIndex={-1}>{messages.Heading}</h1>
          <section className={styles.archive} aria-labelledby="blog-archive-heading">
            <h2 id="blog-archive-heading">{labels.navigation.blog}</h2>
            <p>{messages.Empty}</p>
            <Link href="/" locale={locale} prefetch={false}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="m12 19-7-7 7-7M5 12h14" /></svg>
              {messages.HomeAction}
            </Link>
          </section>
        </div>
        <ReadingDeskImage alt={messages.ImageAlt} className={styles.photograph} sizes={heroSizes} />
      </main>
      <PublicFooter className={styles.footer} labels={labels.footer} currentLocale={locale} currentPage="blog" homeLabel={labels.header.home} navigation={labels.navigation} homeHref={`/${locale}`} />
    </div>
  );
}

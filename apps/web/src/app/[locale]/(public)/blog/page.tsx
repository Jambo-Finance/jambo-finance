import { ArrowUpRight } from "lucide-react";
import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { notFound } from "next/navigation";
import { Button } from "@/components/controls/button";
import { ArtDirectedImage } from "@/components/imagery/art-directed-image";
import { getPublicLabels } from "@/components/public/labels";
import { getPublicPageAlternates } from "@/components/public/page-alternates";
import { PublicPageShell } from "@/components/public/page-shell";
import { EstimatePreviewCallout } from "@/features/public-tax-estimate/estimate-preview-callout";
import { Link } from "@/localization/navigation";
import { routing } from "@/localization/routing";
import { featuredArticle, featuredArticleHref } from "./articles";
import { getBlogMessages } from "./messages";
import styles from "./page.module.css";

const heroSizes = [
  "(max-width: 355px) calc(100vw - 2rem)",
  "(max-width: 610px) calc(100vw - 2.5rem)",
  "(max-width: 650px) calc(38vw - .95rem)",
  "(max-width: 1100px) 34.96vw",
  "min(28.025rem, calc(38vw - 2.09rem))",
].join(", ");

async function getPageContent(params: PageProps<"/[locale]/blog">["params"]) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return { locale, messages: await getBlogMessages(locale) };
}

export async function generateMetadata({ params }: PageProps<"/[locale]/blog">): Promise<Metadata> {
  const { locale, messages } = await getPageContent(params);
  const { title, description } = messages.Metadata;
  const alternates = getPublicPageAlternates(locale, "blog");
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
    alternates,
    openGraph: { type: "website", siteName: "Jambo Finance", url: alternates.canonical, title, description, images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

export default async function BlogPage({ params }: PageProps<"/[locale]/blog">) {
  const { locale, messages } = await getPageContent(params);
  const labels = getPublicLabels(locale);
  const headingId = "blog-heading";
  const article = messages[featuredArticle.messageKey];

  return (
    <PublicPageShell
      locale={locale}
      currentPage="blog"
      headingId={headingId}
      labels={labels}
      mainClassName={`${styles.readingDesk} public-content-width public-glass-surface`}
      footerClassName={styles.footer}
    >
      <div className={styles.copy}>
        <h1 id={headingId} tabIndex={-1}>{messages.Heading}</h1>
        <article
          id={featuredArticle.slug}
          className={`${styles.feature} public-glass-surface`}
          aria-labelledby="featured-article-heading"
        >
          <h2 id="featured-article-heading">{article.title}</h2>
          <p>{article.summary}</p>
          <Button asChild className="gap-2 px-4 text-base">
            <Link href={featuredArticleHref} locale={locale} prefetch={false}>
              {messages.ReadAction}
              <ArrowUpRight aria-hidden="true" />
            </Link>
          </Button>
        </article>
        <EstimatePreviewCallout locale={locale} placement="blog" />
      </div>
      <ArtDirectedImage
        alt={article.imageAlt}
        className={styles.photograph}
        phone={featuredArticle.image.phone}
        wide={featuredArticle.image.wide}
        wideFrom={611}
        sizes={heroSizes}
        loading="eager"
        fetchPriority="high"
      />
    </PublicPageShell>
  );
}

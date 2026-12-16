import { ChevronRight } from "lucide-react";
import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { notFound } from "next/navigation";
import Markdown from "react-markdown";
import { ArtDirectedImage } from "@/components/imagery/art-directed-image";
import { getPublicLabels } from "@/components/public/labels";
import { getPublicPageAlternates } from "@/components/public/page-alternates";
import { PublicPageShell } from "@/components/public/page-shell";
import { EstimatePreviewCallout } from "@/features/public-tax-estimate/estimate-preview-callout";
import { Link } from "@/localization/navigation";
import { routing } from "@/localization/routing";
import { featuredArticle } from "../articles";
import { getBlogMessages } from "../messages";
import { articleLabels, getArticleSections } from "./article-content";
import { ArticleContents } from "./article-contents";
import styles from "./article.module.css";

// Account for object-fit cover when the photo box is narrower than its height allows.
const bannerSizes = "(max-width: 700px) max(100vw, clamp(21.888rem, 100.32vw, 26.448rem)), max(100vw, 46.8rem)";

type ArticlePageProps = PageProps<"/[locale]/blog/[slug]">;

export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: featuredArticle.slug }];
}

async function getArticleContent(params: ArticlePageProps["params"]) {
  const { locale, slug } = await params;
  if (!hasLocale(routing.locales, locale) || slug !== featuredArticle.slug) notFound();
  const messages = await getBlogMessages(locale);
  return { locale, article: messages[featuredArticle.messageKey] };
}

export async function generateMetadata({ params }: ArticlePageProps): Promise<Metadata> {
  const { locale, article } = await getArticleContent(params);
  const { title, summary: description, imageAlt } = article;
  const alternates = getPublicPageAlternates(locale, `blog/${featuredArticle.slug}`);
  const { src: url, width, height } = featuredArticle.image.phone;
  const image = { url, width, height, type: "image/webp", alt: imageAlt };

  return {
    title: `${title} | Jambo Finance`,
    description,
    alternates,
    openGraph: { type: "article", siteName: "Jambo Finance", url: alternates.canonical, title, description, images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

export default async function ArticlePage({ params }: ArticlePageProps) {
  const { locale, article } = await getArticleContent(params);
  const publicLabels = getPublicLabels(locale);
  const labels = articleLabels[locale];
  const headingId = "blog-article-heading";
  const { sections, source, markdown } = getArticleSections(article.markdown);
  const idsByLabel = new Map(sections.map(({ id, label }) => [label, id]));
  const contents = [{ id: "overview", label: labels.overview }, ...sections];

  return (
    <PublicPageShell
      locale={locale}
      currentPage="blog"
      headingId={headingId}
      labels={publicLabels}
      mainClassName={styles.articlePage}
      footerClassName={styles.footer}
    >
      <article aria-labelledby={headingId}>
        <header className={styles.banner}>
          {(["light", "dark"] as const).map(theme => (
            <ArtDirectedImage key={theme} alt=""
              className={`${styles.bannerPhoto} ${theme === "dark" ? styles.darkPhoto : styles.lightPhoto}`}
              phone={{ src: `/images/blog/tax-records-banner-${theme}-phone.webp`, width: 960, height: 800 }}
              wide={{ src: `/images/blog/tax-records-banner-${theme}-wide.webp`, width: 1920, height: 800 }}
              wideFrom={701} sizes={bannerSizes} quality={75} loading="lazy" fetchPriority="high" />
          ))}
          <div className={styles.bannerCopy}>
            <nav aria-label={labels.breadcrumb}>
              <ol className={styles.breadcrumbs}>
                <li><Link href="/blog" locale={locale} prefetch={false}>{publicLabels.navigation.blog}</Link></li>
                <li>
                  <ChevronRight size={16} aria-hidden="true" />
                  <Link href={`/blog#${featuredArticle.slug}`} locale={locale} prefetch={false}>{labels.topic}</Link>
                </li>
              </ol>
            </nav>
            <h1 id={headingId} tabIndex={-1}>{article.title}</h1>
          </div>
        </header>
        <div className={styles.reading}>
          <ArticleContents label={labels.contents} sections={contents} />
          <div className={styles.prose}>
            <h2 id="overview" tabIndex={-1}>{labels.overview}</h2>
            <p className={styles.summary}>{article.summary}</p>
            <Markdown skipHtml components={{
              h2({ children }) {
                const id = typeof children === "string" ? idsByLabel.get(children) : undefined;
                return <h2 id={id} tabIndex={id ? -1 : undefined}>{children}</h2>;
              },
            }}>{markdown}</Markdown>
          </div>
          <aside className={styles.related} aria-labelledby="article-resources">
            <h2 id="article-resources">{labels.related}</h2>
            <ul>
              <li><a href={source.href}>{source.label}</a></li>
              <li><Link href="/help#help-guides" locale={locale} prefetch={false}>{labels.guides}</Link></li>
            </ul>
            <EstimatePreviewCallout locale={locale} placement="article" />
          </aside>
        </div>
      </article>
    </PublicPageShell>
  );
}

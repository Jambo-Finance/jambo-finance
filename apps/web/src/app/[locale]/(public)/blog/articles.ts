export const featuredArticle = {
  slug: "tax-records",
  messageKey: "TaxRecords",
  image: {
    phone: { src: "/images/blog/records-at-kitchen-table-phone.webp", width: 720, height: 480 },
    wide: { src: "/images/blog/records-at-kitchen-table-wide.webp", width: 720, height: 900 },
  },
} as const;

export const featuredArticleHref = `/blog/${featuredArticle.slug}` as const;

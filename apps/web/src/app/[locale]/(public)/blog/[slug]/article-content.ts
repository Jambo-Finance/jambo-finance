import "server-only";

const sectionIds = ["tax-year-folder", "file-as-they-arrive", "check-for-missing-records"];
const irsGuidanceHref = "https://www.irs.gov/taxtopics/tc305";

export const articleLabels = {
  en: {
    breadcrumb: "Breadcrumb",
    topic: "Tax records",
    overview: "Keep your records in one place",
    contents: "In this article",
    related: "Related resources",
    guides: "Browse Help guides",
  },
  sw: {
    breadcrumb: "Njia ya kufika kwenye ukurasa huu",
    topic: "Nyaraka za tax",
    overview: "Weka nyaraka zako sehemu moja",
    contents: "Katika makala hii",
    related: "Vyanzo vingine",
    guides: "Soma miongozo kwenye Msaada",
  },
} as const;

export function getArticleSections(markdown: string) {
  const headings = [...markdown.matchAll(/^## (.+)$/gm)];
  const sections = sectionIds.map((id, index) => ({ id, label: headings[index]?.[1] ?? "" }));
  const trimmed = markdown.trimEnd();
  const source = trimmed.split("\n\n").at(-1);
  const irsSuffix = `](${irsGuidanceHref})`;
  if (headings.length !== sectionIds.length || !source?.startsWith("[") || !source.endsWith(irsSuffix)) {
    throw new Error("The tax records article requires its three sections and IRS source.");
  }

  return {
    sections,
    source: { href: irsGuidanceHref, label: source.slice(1, -irsSuffix.length) },
    markdown: trimmed.slice(0, -source.length).trimEnd(),
  };
}

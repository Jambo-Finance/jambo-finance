import { headers } from "next/headers";
import { outfitFont } from "@/components/branding/outfit-font";
import { getErrorMessages } from "@/components/error-pages/error-messages";
import { getNotFoundMetadata } from "@/components/error-pages/error-metadata";
import { PaperIllustration } from "@/components/error-pages/paper-illustration";
import { StandaloneNotFoundShell } from "@/components/error-pages/standalone-not-found-shell";
import { defaultTheme } from "@/components/theme/theme-settings";
import "./globals.css";

async function notFoundLocale() {
  return (await headers()).get("x-jambo-finance-not-found-locale") === "sw" ? "sw" : "en";
}

export async function generateMetadata() {
  return getNotFoundMetadata(await notFoundLocale());
}

export default async function GlobalNotFound() {
  const locale = await notFoundLocale();
  const { NotFound, Actions } = getErrorMessages(locale);

  return (
    <html lang={locale === "sw" ? "sw-TZ" : "en"} className={outfitFont.variable}
      data-theme={defaultTheme} suppressHydrationWarning>
      <body>
        <StandaloneNotFoundShell locale={locale}>
          <main className="error-recovery-main" aria-labelledby="error-page-heading">
            <PaperIllustration status="404" />
            <div className="error-recovery-copy">
              <h1 id="error-page-heading" tabIndex={-1}>{NotFound.heading}</h1>
              <p>{NotFound.description}</p>
              <div className="error-recovery-actions">
                <a className="error-primary-action" href={`/${locale}`}>{Actions.home}</a>
              </div>
            </div>
          </main>
        </StandaloneNotFoundShell>
      </body>
    </html>
  );
}

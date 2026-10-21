import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { hasLocale, NextIntlClientProvider } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { routing } from '@/localization/routing';
import { FaviconTheme } from '@/components/branding/favicon-theme';
import '@/app/globals.css';

const outfit = localFont({
  src: '../../fonts/outfit-variable.woff2',
  weight: '100 900',
  style: 'normal',
  display: 'swap',
  variable: '--font-jambo-finance-sans',
});

const fingerPaint = localFont({
  src: '../../fonts/jambo-finance-paint-en-sw-regular.woff2',
  weight: '400',
  style: 'normal',
  display: 'swap',
  variable: '--font-jambo-finance-paint',
  adjustFontFallback: false,
});

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export const dynamicParams = false;

export async function generateMetadata({
  params,
}: LayoutProps<'/[locale]'>): Promise<Metadata> {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  const t = await getTranslations({ locale, namespace: 'Metadata' });

  return {
    metadataBase: new URL('https://jambofinance.com'),
    title: t('title'),
    description: t('description'),
    icons: {
      apple: [
        { url: '/icons/jambo-finance-apple-touch-icon.png', sizes: '180x180' },
      ],
    },
  };
}

export default async function LocaleLayout({
  children,
  params,
}: LayoutProps<'/[locale]'>) {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  return (
    <html
      lang={locale === 'sw' ? 'sw-TZ' : 'en'}
      className={`${outfit.variable} ${fingerPaint.variable}`}
      data-theme='light'
      suppressHydrationWarning
    >
      <body>
        <ThemeProvider>
          <FaviconTheme />
          <NextIntlClientProvider locale={locale} messages={null}>
            {children}
          </NextIntlClientProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}

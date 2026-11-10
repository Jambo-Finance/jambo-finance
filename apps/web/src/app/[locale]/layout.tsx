import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { hasLocale, NextIntlClientProvider } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { routing } from '@/localization/routing';
import { FaviconTheme } from '@/components/branding/favicon-theme';
import { outfitFont } from '@/components/branding/outfit-font';
import { getNotFoundMetadata } from '@/components/error-pages/error-metadata';
import { ToastProvider } from '@/components/feedback/toast';
import { getNotificationMessages } from '@/features/notifications/messages';
import '@/app/globals.css';

const fingerPaint = localFont({
  src: '../../fonts/jambo-finance-paint-en-sw-regular.woff2',
  weight: '400',
  style: 'normal',
  display: 'swap',
  variable: '--font-jambo-finance-paint',
  adjustFontFallback: false,
  preload: false,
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
    // Rendering still rejects this locale below; metadata must not recurse into
    // the invalid locale's request configuration during native 404 recovery.
    return getNotFoundMetadata(routing.defaultLocale);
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

  const notifications = await getNotificationMessages(locale);

  return (
    <html
      lang={locale === 'sw' ? 'sw-TZ' : 'en'}
      className={`${outfitFont.variable} ${fingerPaint.variable}`}
      data-theme='light'
      suppressHydrationWarning
    >
      <body>
        <ThemeProvider>
          <FaviconTheme />
          <NextIntlClientProvider locale={locale} messages={null}>
            <ToastProvider dismissLabel={notifications.dismissLabel} viewportLabel={notifications.viewportLabel}>
              {children}
            </ToastProvider>
          </NextIntlClientProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}

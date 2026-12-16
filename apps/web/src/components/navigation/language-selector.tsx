'use client';

import { hasLocale } from 'next-intl';
import { NativeSelect } from '@/components/controls/native-select';
import { usePathname, useRouter } from '@/localization/navigation';
import { routing, type Locale } from '@/localization/routing';

type LanguageSelectorProps = {
  currentLocale: Locale;
  label: string;
  className: string;
  preserveSearchParams?: boolean;
  destination?: string | null;
  beforeChange?: () => boolean;
};

export const publicLanguageNames = {
  en: { name: 'English', lang: 'en' },
  sw: { name: 'Kiswahili', lang: 'sw-TZ' },
} as const satisfies Record<Locale, { name: string; lang: string }>;

export function useLocaleChange({
  currentLocale,
  preserveSearchParams = false,
  destination,
  beforeChange,
}: Pick<LanguageSelectorProps, 'currentLocale' | 'preserveSearchParams' | 'destination' | 'beforeChange'>) {
  const pathname = usePathname();
  const router = useRouter();

  return (nextLocale: string) => {
    if (!hasLocale(routing.locales, nextLocale) || nextLocale === currentLocale || destination === null) return;
    if (beforeChange && !beforeChange()) return;

    // next-intl owns locale prefixes and the configured preference cookie.
    // Auth link parameters belong to the current URL; retain duplicates
    // so the receiving page can reject ambiguous token/error values.
    const nextDestination = destination === undefined
      ? preserveSearchParams ? `${pathname}${window.location.search}` : pathname
      : destination;
    router.replace(nextDestination, { locale: nextLocale, scroll: false });
  };
}

export function LanguageSelector({
  currentLocale,
  label,
  className,
  preserveSearchParams = false,
  destination,
  beforeChange,
}: LanguageSelectorProps) {
  const changeLocale = useLocaleChange({ currentLocale, preserveSearchParams, destination, beforeChange });

  return (
    <NativeSelect
      containerClassName='shrink-0 text-foreground'
      aria-label={label}
      value={currentLocale}
      data-jambo-finance-glass-surface=''
      onChange={(event) => changeLocale(event.target.value)}
      className={className}
    >
      <option value='en' lang={publicLanguageNames.en.lang}>
        {publicLanguageNames.en.name}
      </option>
      <option value='sw' lang={publicLanguageNames.sw.lang} aria-label='Kiswahili, Tanzania'>
        {publicLanguageNames.sw.name}
      </option>
    </NativeSelect>
  );
}

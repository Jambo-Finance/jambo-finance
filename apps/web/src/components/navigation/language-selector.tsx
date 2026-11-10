'use client';

import { hasLocale } from 'next-intl';
import { usePathname, useRouter } from '@/localization/navigation';
import { routing, type Locale } from '@/localization/routing';

type LanguageSelectorProps = {
  currentLocale: Locale;
  label: string;
  className: string;
  preserveSearchParams?: boolean;
  beforeChange?: () => boolean;
};

export function LanguageSelector({
  currentLocale,
  label,
  className,
  preserveSearchParams = false,
  beforeChange,
}: LanguageSelectorProps) {
  const pathname = usePathname();
  const router = useRouter();

  return (
    <span className='relative inline-flex shrink-0 text-foreground'>
      <select
        aria-label={label}
        value={currentLocale}
        data-jambo-finance-glass-surface=''
        onChange={(event) => {
          const nextLocale = event.target.value;
          if (
            hasLocale(routing.locales, nextLocale) &&
            nextLocale !== currentLocale
          ) {
            if (beforeChange && !beforeChange()) return;
            // next-intl owns locale prefixes and the configured preference cookie.
            // Auth link parameters belong to the current URL; retain duplicates
            // so the receiving page can reject ambiguous token/error values.
            const destination = preserveSearchParams ? `${pathname}${window.location.search}` : pathname;
            router.replace(destination, {
              locale: nextLocale,
              scroll: false,
            });
          }
        }}
        className={className}
      >
        <option value='en' lang='en'>
          English
        </option>
        <option value='sw' lang='sw-TZ' aria-label='Kiswahili, Tanzania'>
          Kiswahili
        </option>
      </select>
      <svg
        className='pointer-events-none absolute inset-e-3 top-1/2 size-3.5 -translate-y-1/2 fill-none stroke-current forced-colors:hidden'
        viewBox='0 0 16 16'
        strokeWidth='1.5'
        strokeLinecap='round'
        strokeLinejoin='round'
        aria-hidden='true'
        focusable='false'
      >
        <path d='m4 6 4 4 4-4' />
      </svg>
    </span>
  );
}

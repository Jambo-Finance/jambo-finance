'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import { publicLanguageNames, useLocaleChange } from '@/components/navigation/language-selector';
import { routing, type Locale } from '@/localization/routing';

const loadLanguageOptions = () => import('./language-options');
type LanguageOptionsModule = Awaited<ReturnType<typeof loadLanguageOptions>>;
const languageFlags = { en: '🇺🇸', sw: '🇹🇿' } satisfies Record<Locale, string>;

export type PublicLanguageSelectorProps = {
  currentLocale: Locale;
  label: string;
  placement: 'header' | 'menu';
};

export function PublicLanguageFlag({ locale }: { locale: Locale }) {
  return <span className='public-language-flag' aria-hidden='true'>{languageFlags[locale]}</span>;
}

export function PublicLanguageValue({ locale }: { locale: Locale }) {
  const selected = publicLanguageNames[locale];
  return <>
    <PublicLanguageFlag locale={locale} />
    <span className='public-language-name' lang={selected.lang}>{selected.name}</span>
  </>;
}

export function PublicLanguageSelector(props: PublicLanguageSelectorProps) {
  const [LanguageOptions, setLanguageOptions] = useState<LanguageOptionsModule['default']>();
  const [pending, setPending] = useState(false);
  const opening = useRef<ReturnType<typeof loadLanguageOptions> | null>(null);

  useEffect(() => () => { opening.current = null; }, []);

  function cancelOpening() {
    if (!opening.current) return;
    opening.current = null;
    setPending(false);
  }

  function openOptions() {
    if (opening.current) return;
    const request = loadLanguageOptions();
    opening.current = request;
    setPending(true);
    void request.then(({ default: Options }) => {
      if (request !== opening.current) return;
      cancelOpening();
      setLanguageOptions(() => Options);
    }).catch(() => {
      if (request === opening.current) cancelOpening();
    });
  }
  const changeLocale = useLocaleChange({ currentLocale: props.currentLocale });
  const selected = publicLanguageNames[props.currentLocale];
  if (LanguageOptions) return <LanguageOptions {...props} onChange={changeLocale} />;

  return (
    <button
      type='button'
      role='combobox'
      aria-label={`${props.label}, ${selected.name}`}
      aria-haspopup='listbox'
      aria-expanded={false}
      aria-busy={pending || undefined}
      aria-autocomplete='none'
      className='public-language-trigger flex w-fit items-center justify-between gap-1.5 py-2 pr-2 pl-2.5 text-sm whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50'
      data-slot='select-trigger'
      data-size='default'
      data-placement={props.placement}
      data-state='closed'
      onClick={openOptions}
      onBlur={cancelOpening}
      onKeyDown={event => {
        if (event.key === 'Escape' && opening.current) {
          event.preventDefault();
          event.stopPropagation();
          cancelOpening();
        }
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          openOptions();
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const locale = routing.locales.find(locale => (
            publicLanguageNames[locale].name[0].toLowerCase() === event.key.toLowerCase()
          ));
          if (locale) changeLocale(locale);
        }
      }}
    >
      <span data-slot='select-value'><PublicLanguageValue locale={props.currentLocale} /></span>
      <ChevronDownIcon className='pointer-events-none size-4 shrink-0' />
    </button>
  );
}

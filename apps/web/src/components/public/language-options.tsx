'use client';

import { publicLanguageNames } from '@/components/navigation/language-selector';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { routing } from '@/localization/routing';
import { PublicLanguageFlag, PublicLanguageValue, type PublicLanguageSelectorProps } from './language-selector';

export default function LanguageOptions({ currentLocale, label, placement, onChange }: PublicLanguageSelectorProps & {
  onChange: (locale: string) => void;
}) {
  return (
    <Select value={currentLocale} onValueChange={onChange} defaultOpen>
      <SelectTrigger
        aria-label={`${label}, ${publicLanguageNames[currentLocale].name}`}
        className='public-language-trigger'
        data-placement={placement}
      >
        <SelectValue><PublicLanguageValue locale={currentLocale} /></SelectValue>
      </SelectTrigger>
      <SelectContent
        aria-label={label}
        className='public-language-content'
        position='popper'
        align={placement === 'menu' ? 'start' : 'end'}
        side={placement === 'menu' ? 'top' : 'bottom'}
        sideOffset={4}
      >
        {routing.locales.map((locale) => {
          const { name, lang } = publicLanguageNames[locale];

          return (
            <SelectItem
              key={locale}
              className='public-language-item'
              lang={lang}
              textValue={name}
              value={locale}
            >
              <PublicLanguageFlag locale={locale} />
              {name}
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

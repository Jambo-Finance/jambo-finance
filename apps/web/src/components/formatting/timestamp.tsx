import type { ComponentProps } from 'react';

/** The browser's current timezone is intentional for these existing views. */
export function Timestamp({ value, locale, ...props }: Omit<ComponentProps<'time'>, 'dateTime' | 'children'> & {
  value: string; locale: string;
}) {
  return <time {...props} dateTime={value}>{new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(value))}</time>;
}

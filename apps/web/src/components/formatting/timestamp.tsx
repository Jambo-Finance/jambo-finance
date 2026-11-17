import type { ComponentProps } from 'react';
import { formatTimestamp } from './format-timestamp';

/** The browser's current timezone is intentional for these existing views. */
export function Timestamp({ value, locale, ...props }: Omit<ComponentProps<'time'>, 'dateTime' | 'children'> & {
  value: string; locale: string;
}) {
  return <time {...props} dateTime={value}>{formatTimestamp(value, locale)}</time>;
}

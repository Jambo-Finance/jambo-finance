const shortDateTime = { dateStyle: 'medium', timeStyle: 'short' } as const;
const utcWithZone = {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  timeZone: 'UTC', timeZoneName: 'short',
} as const;
const formats = {
  local: shortDateTime,
  utc: { ...shortDateTime, timeZone: 'UTC' },
  utcWithZone,
  utcWithSeconds: { ...utcWithZone, second: '2-digit' },
} satisfies Record<string, Intl.DateTimeFormatOptions>;

type TimestampFormat = keyof typeof formats;

const cachedLocales = new Set(['en', 'en-US', 'sw', 'sw-TZ']);
const formatters: Partial<Record<TimestampFormat, Map<string, Intl.DateTimeFormat>>> = {};

export function formatTimestamp(value: string, locale: string, format: TimestampFormat = 'local'): string {
  const date = new Date(value);
  if (!cachedLocales.has(locale)) return new Intl.DateTimeFormat(locale, formats[format]).format(date);

  const locales = formatters[format] ??= new Map();
  let formatter = locales.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, formats[format]);
    locales.set(locale, formatter);
  }
  return formatter.format(date);
}

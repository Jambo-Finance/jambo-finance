import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import en from '../../../message-catalogs/general-support/entry/en.json';
import sw from '../../../message-catalogs/general-support/entry/sw.json';

/** Fixed public destination. No Auth state, credentials, query or ticket proof
 * is accepted or forwarded by this small presentational entry. */
export function GeneralSupportSignInEntry({ locale }: { locale: Locale }) {
  const labels = locale === 'sw' ? sw : en;
  return <p className='authentication-switch'>{labels.prompt}{' '}
    <Link href='/support' locale={locale} className='authentication-secondary-link'>{labels.link}</Link>
  </p>;
}

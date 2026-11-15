import 'server-only';

import type { Metadata } from 'next';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import en from '../../../message-catalogs/authentication/get-help-signing-in/en.json';
import sw from '../../../message-catalogs/authentication/get-help-signing-in/sw.json';

const messages = { en, sw };

export function getSignInHelpMetadata({ locale }: { locale: Locale }): Metadata {
  const { title, description } = messages[locale].Metadata;
  return {
    title,
    description,
    referrer: 'no-referrer',
    robots: { index: false, follow: false },
  };
}

export function SignInHelpContent({ locale }: { locale: Locale }) {
  const copy = messages[locale];
  return (
    <>
      <h1 className='authentication-heading'>{copy.heading}</h1>
      <div className='authentication-form authentication-sign-in-help'>
        <p className='authentication-description'>{copy.description}</p>
        <p className='authentication-description'>{copy.supportMessage}</p>
        <div className='authentication-recovery-actions'>
          <Button asChild>
            <Link href='/support' locale={locale} prefetch={false}>{copy.getSupport}</Link>
          </Button>
          <Link className='authentication-secondary-link' href='/sign-in' locale={locale} prefetch={false}>
            {copy.backToSignIn}
          </Link>
        </div>
      </div>
    </>
  );
}

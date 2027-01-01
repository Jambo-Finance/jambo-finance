import 'server-only';

import type { Metadata } from 'next';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import en from '../../../message-catalogs/authentication/get-help-signing-in/en.json';
import sw from '../../../message-catalogs/authentication/get-help-signing-in/sw.json';

const messages = { en, sw };
const methods = ['savedCode', 'authenticator', 'passkey', 'originalPassword', 'noMethod'] as const;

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
        <div className='min-w-0 divide-y divide-(--authentication-panel-border)'>
          {methods.map(method => {
            const help = copy.methods[method];
            return (
              <details key={method} name='sign-in-method' data-sign-in-method={method}
                className='authentication-reset-help'>
                <summary>{help.title}</summary>
                <div className='grid min-w-0 gap-2 pb-3'>
                  <p>{help.find}</p>
                  <p>{help.next}</p>
                  {method !== 'noMethod' && <Link href='/sign-in' locale={locale} prefetch={false}
                    className='authentication-secondary-link justify-self-start'>
                    {copy.backToSignIn}
                  </Link>}
                </div>
              </details>
            );
          })}
        </div>
        <p className='authentication-reset-help'>{copy.supportMessage}</p>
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

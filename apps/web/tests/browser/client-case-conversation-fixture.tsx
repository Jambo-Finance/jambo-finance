'use client';

// A disposable loopback operator and real application-parent composition only.
import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { NextIntlClientProvider } from 'next-intl';
import { ThemeProvider } from '@/components/theme/theme-provider';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import { clientCaseConversationPath } from '@/features/tax-filing-cases/client-routes';
import { WorkspaceProvider } from '@/features/staff-workspace/context';
import { WorkspaceFrame } from '@/features/staff-workspace/frame';
import { workspaceLabels } from '@/features/staff-workspace/labels';
import type { Locale } from '@/localization/routing';
import { ClientAccountFixtureLayout } from './client-account-fixture';
import en from '../../message-catalogs/en.json';
import sw from '../../message-catalogs/sw.json';

export function ClientCaseAccountFrame(props: { children: ReactNode; locale: Locale; origin: string;
  authenticationMessages: AuthenticationMessages }) {
  return <ClientAccountFixtureLayout {...props} />;
}

export function ClientCaseStaffFrame({ children, locale, origin, authenticationMessages }: {
  children: ReactNode; locale: Locale; origin: string; authenticationMessages: AuthenticationMessages;
}) {
  const messages = locale === 'sw' ? sw : en;
  const navigationLabels = { home: messages.LocaleNavigation.home, language: messages.LocaleNavigation.label,
    toNight: messages.ThemeSwitch.toNight, toDay: messages.ThemeSwitch.toDay };
  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={messages}>
    <ThemeProvider><WorkspaceProvider locale={locale} origin={origin} labels={workspaceLabels[locale]}>
      <WorkspaceFrame navigationLabels={navigationLabels} authenticationMessages={authenticationMessages}>{children}</WorkspaceFrame>
    </WorkspaceProvider></ThemeProvider>
  </NextIntlClientProvider>;
}

export default function ClientCaseConversationFixture({ actors, taxFilingCaseId, mailEnabled = false }: {
  actors: { key: string; name: string; kind: string }[]; taxFilingCaseId: string; mailEnabled?: boolean;
}) {
  const [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  async function operate(operation: string, actor: string, destination?: string) {
    setBusy(true); setNotice('');
    try {
      const response = await fetch('/api/fixture-operator', { method: 'POST', credentials: 'same-origin',
        cache: 'no-store', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation, actor }) });
      if (!response.ok) throw new Error('Fixture action failed');
      const result = await response.json();
      if (destination) window.location.assign(destination);
      else setNotice(JSON.stringify(result));
    } catch { setNotice('The synthetic fixture action could not be confirmed.'); }
    finally { setBusy(false); }
  }
  const conversation = clientCaseConversationPath(taxFilingCaseId);
  return <main style={{ padding: '2rem', maxWidth: '58rem', margin: 'auto' }}>
    <h1>Synthetic client and staff case conversation</h1>
    <p>Owned disposable records only. Native signed cookies, current Account profile/session handlers and case permissions are real. Factor evidence is seeded; this does not test a physical MFA or passkey ceremony.</p>
    <p>Use a client or separately admitted spouse to read and reply. Use the founder to assign support, then staff to reply. Revocation controls change only these synthetic records.</p>
    <p>Test tax filing case: <code>{taxFilingCaseId}</code></p>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
      {actors.map(actor => <button key={actor.key} disabled={busy} onClick={() => void operate('session', actor.key,
        actor.kind === 'client' ? `/en${conversation}` : '/en/staff/work/conversations')}>
        Use {actor.name}
      </button>)}
    </div>
    <p><Link prefetch={false} href={`/en${conversation}`}>Open English client conversation</Link>{' · '}
      <Link prefetch={false} href={`/sw${conversation}`}>Open Swahili client conversation</Link>{' · '}
      <Link prefetch={false} href='/en/staff/work/conversations'>Open Staff Workspace</Link></p>
    <hr />
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
      {['client', 'spouse'].map(key => <button key={key} disabled={busy}
        onClick={() => void operate('revoke-membership', key)}>Remove synthetic {key} case access</button>)}
      {actors.map(actor => <button key={actor.key} disabled={busy}
        onClick={() => void operate('revoke-session', actor.key)}>Revoke {actor.key} session</button>)}
      <button disabled={busy || !mailEnabled} onClick={() => void operate('mail-step', 'client')}>Process fake SES delivery</button>
      <button disabled={busy || !mailEnabled} onClick={() => void operate('mail-inspect', 'client')}>Inspect fake delivery state</button>
    </div>
    {!mailEnabled && <p>Mail setup is not connected in this fixture yet. No email delivery acceptance is implied.</p>}
    <p role='status'>{notice}</p>
  </main>;
}

'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { ToastProvider } from '@/components/feedback/toast';
import { ClientAccountProvider } from '@/features/client-account/context';
import { ClientAccountFrame } from '@/features/client-account/frame';
import { ClientAccountHome } from '@/features/client-account/home';
import { clientAccountLabels, intakeLabels } from '@/features/client-account/labels';
import { accountSettingsLabels } from '@/features/account-settings/labels';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import type { NotificationMessages } from '@/features/notifications/messages';
import type { Locale } from '@/localization/routing';
import en from '../../message-catalogs/en.json';
import sw from '../../message-catalogs/sw.json';
import '@/features/client-account/account.css';
import '@/features/authentication/screens.css';

const catalogs = { en, sw };
const scenarios = [
  ['normal', 'Two saved passkeys'],
  ['empty', 'No saved passkeys'],
  ['paginated', 'Twenty-six saved passkeys'],
  ['stale', 'Recent sign-in required for changes'],
  ['uncertain-next-rename', 'Next rename saves, then returns HTTP 503'],
  ['current-key-removal', 'Removing the first key invalidates session proof'],
] as const;

type FixtureCounts = {
  scenario: string;
  keys: number;
  factorChanged: boolean;
  renameRequests: number;
  renameWrites: number;
  removeRequests: number;
  removeWrites: number;
  listRequests: number;
};

/** Fixture controls are outside the actual account boundary and contain no real data. */
function FixtureControls() {
  const [scenario, setScenario] = useState('normal');
  const [counts, setCounts] = useState<FixtureCounts | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function refreshCounts() {
    try {
      const response = await fetch('/api/fixture-status', { cache: 'no-store', redirect: 'error' });
      if (!response.ok) throw new Error('Synthetic fixture status unavailable.');
      const status = await response.json() as FixtureCounts;
      setCounts(status); setScenario(status.scenario); setError(false);
    } catch { setError(true); }
  }
  useEffect(() => {
    let current = true;
    void fetch('/api/fixture-status', { cache: 'no-store', redirect: 'error' })
      .then(response => {
        if (!response.ok) throw new Error('Synthetic fixture status unavailable.');
        return response.json() as Promise<FixtureCounts>;
      })
      .then(status => {
        if (current) { setCounts(status); setScenario(status.scenario); setError(false); }
      }, () => { if (current) setError(true); });
    return () => { current = false; };
  }, []);
  async function reset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(false);
    try {
      const response = await fetch('/api/fixture-control', {
        method: 'POST', cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scenario }),
      });
      if (!response.ok) throw new Error('Synthetic fixture reset failed.');
      window.location.reload();
    } catch { setBusy(false); setError(true); }
  }
  return <aside aria-label='Synthetic passkey fixture controls' style={{
    borderBottom: '1px solid var(--border)', padding: '0.75rem',
    background: 'var(--muted)', color: 'var(--foreground)', fontSize: '0.875rem',
  }}>
    <p><strong>Synthetic UI review.</strong> These account and passkey records exist only in this temporary server.
      No database, native authentication or email is used.</p>
    <form onSubmit={event => void reset(event)} style={{
      display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: '0.75rem', marginTop: '0.5rem',
    }}>
      <label style={{ display: 'grid', gap: '0.25rem', minWidth: 0, maxWidth: '100%' }}>
        Fixture scenario
        <select id='passkey-fixture-scenario' value={scenario} onChange={event => setScenario(event.target.value)}
          disabled={busy} style={{ minWidth: 0, maxWidth: '100%', color: 'var(--foreground)', background: 'var(--background)', padding: '0.5rem' }}>
          {scenarios.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <button id='passkey-fixture-reset' type='submit' disabled={busy}
        style={{ padding: '0.5rem', border: '1px solid var(--border)', borderRadius: 'var(--radius)' }}>
        Reset scenario and reload
      </button>
      <button id='passkey-fixture-counts' type='button' disabled={busy} onClick={() => void refreshCounts()}
        style={{ padding: '0.5rem', border: '1px solid var(--border)', borderRadius: 'var(--radius)' }}>
        Refresh fixture counts
      </button>
    </form>
    {error && <p role='alert'>The synthetic fixture request failed. Try again.</p>}
    {counts && <output id='passkey-fixture-status' style={{
      display: 'block', marginTop: '0.5rem', overflowWrap: 'anywhere',
    }}>
      {'Scenario: ' + counts.scenario + '; saved keys: ' + counts.keys
        + '; rename requests/writes: ' + counts.renameRequests + '/' + counts.renameWrites
        + '; remove requests/writes: ' + counts.removeRequests + '/' + counts.removeWrites
        + '; list requests: ' + counts.listRequests
        + '; current proof removed: ' + String(counts.factorChanged)}
    </output>}
  </aside>;
}

export function PasskeyFixtureRoot({ locale, notifications, children }: {
  locale: Locale; notifications: NotificationMessages; children: ReactNode;
}) {
  return <NextIntlClientProvider locale={locale} messages={null} timeZone='UTC'>
    <ThemeProvider><ToastProvider dismissLabel={notifications.dismissLabel} viewportLabel={notifications.viewportLabel}>
      <FixtureControls />
      {children}
    </ToastProvider></ThemeProvider>
  </NextIntlClientProvider>;
}

/** Actual product providers, account frame, home and passkey controls; only HTTP data is synthetic. */
export function PasskeyAccountFixture({ locale, origin, authenticationMessages }: {
  locale: Locale; origin: string; authenticationMessages: AuthenticationMessages;
}) {
  const navigation = catalogs[locale].LocaleNavigation, theme = catalogs[locale].ThemeSwitch;
  return <ClientAccountProvider locale={locale} origin={origin} labels={clientAccountLabels[locale]}
    settingsLabels={accountSettingsLabels[locale]} intakeLabels={intakeLabels[locale]}
    authenticationMessages={authenticationMessages} navigationLabels={{
      home: navigation.home, language: navigation.label, toNight: theme.toNight, toDay: theme.toDay,
    }}>
    <ClientAccountFrame><ClientAccountHome /></ClientAccountFrame>
  </ClientAccountProvider>;
}

export default PasskeyAccountFixture;

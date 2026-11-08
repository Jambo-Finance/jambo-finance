'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NativeOnboardingExperience } from '@/features/authentication/onboarding-native-experience';
import type { NativeOnboardingMessages } from '@/features/authentication/onboarding-native-messages';
import type { OnboardingStatus } from '@/features/authentication/onboarding-native-contract';
import { createWorkspaceController } from '@/features/tax-filing-cases/controller';
import { workspaceLabels } from '@/features/tax-filing-cases/copy';
import { createWorkspaceHttpPort } from '@/features/tax-filing-cases/http';
import { TaxFilingWorkspace } from '@/features/tax-filing-cases/workspace';
import { routing } from '@/localization/routing';
import '@/features/authentication/layout.css';
import '@/features/authentication/onboarding.css';

const copy = {
  en: { title: 'Signup and tax filing case test', account: 'Test account', verify: 'Verify this test email',
    captured: 'Verification email is captured here for testing; it is not sent.', check: 'Check account readiness',
    prepare: 'Assign test support roles', instructions: 'Finish setup for each test account. Then sign in as the first founder to prepare support.',
    ready: 'Accounts ready', failed: 'The test action could not be confirmed. Check the current session.',
    lose: 'Lose the next reply response', done: 'Test action completed.' },
  sw: { title: 'Majaribio ya usajili na jalada la kodi', account: 'Akaunti ya majaribio', verify: 'Thibitisha barua pepe hii ya majaribio',
    captured: 'Barua pepe ya uthibitisho inahifadhiwa hapa kwa majaribio; haitumwi.', check: 'Kagua kama akaunti iko tayari',
    prepare: 'Weka majukumu ya msaada ya majaribio', instructions: 'Kamilisha usanidi wa kila akaunti ya majaribio. Kisha ingia kama mwanzilishi wa kwanza ili kuweka ruhusa za msaada.',
    ready: 'Akaunti zilizo tayari', failed: 'Hatukuweza kuthibitisha hatua ya majaribio. Kagua kipindi cha sasa.',
    lose: 'Usionyeshe matokeo ya jibu linalofuata', done: 'Hatua ya majaribio imekamilika.' },
};
type FixtureState = { registered: number; total: number; prepared: boolean; taxFilingCaseId: string | null;
  canPrepare: boolean; showWorkspace: boolean };
const empty: FixtureState = { registered: 0, total: 4, prepared: false, taxFilingCaseId: null, canPrepare: false, showWorkspace: false };

export default function ConnectedAuthCaseFixture({ origin, messages, plan }: {
  origin: string; messages: Record<'en' | 'sw', NativeOnboardingMessages>;
  plan: { key: string; name: string; email: string }[];
}) {
  const controller = useMemo(() => createWorkspaceController(createWorkspaceHttpPort('/api/workspace')), []);
  const [locale, setLocale] = useState<'en' | 'sw'>('en');
  const [selected, setSelected] = useState(plan[0].key);
  const [state, setState] = useState(empty);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const session = useRef<string | null>(null);
  const generation = useRef(0);
  const labels = copy[locale];
  const selectedPerson = plan.find((person) => person.key === selected)!;
  const clearWorkspace = useCallback(() => {
    generation.current++; controller.invalidate(); setBusy(false); setNotice('');
    setState((current) => ({ ...current, showWorkspace: false, canPrepare: false }));
  }, [controller]);
  const sessionChanged = useCallback((status: OnboardingStatus | null) => {
    const key = status?.state === 'authenticated' ? `${status.account.id}:${status.session.id}` : null;
    if (!status || status.state === 'signed-out' || !status.setupComplete || session.current !== key) clearWorkspace();
    session.current = key;
  }, [clearWorkspace]);
  useEffect(() => () => controller.conceal(), [controller]);
  useEffect(() => {
    document.documentElement.lang = locale === 'sw' ? 'sw-TZ' : 'en';
    // The fixture reuses the configured preference; it creates no auth-locale authority.
    const cookie = routing.localeCookie;
    if (typeof cookie === 'object' && cookie.name) document.cookie = `${cookie.name}=${locale}; Path=/; SameSite=Lax`;
  }, [locale]);

  async function action(operation: string, key?: string) {
    const started = generation.current;
    setBusy(true); setNotice('');
    try {
      const response = await fetch('/api/fixture', { method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, cache: 'no-store', redirect: 'error',
        body: JSON.stringify({ operation, ...(key ? { key } : {}) }) });
      if (!response.ok) throw new Error('FIXTURE_UNCONFIRMED');
      const value = await response.json();
      if (started !== generation.current) return;
      if (operation === 'adopt' || operation === 'prepare') {
        setState(value);
        if (value.showWorkspace && value.taxFilingCaseId) await controller.open(value.taxFilingCaseId);
      }
      setNotice(labels.done);
    } catch { if (started === generation.current) setNotice(labels.failed); }
    finally { if (started === generation.current) setBusy(false); }
  }
  return <>
    <aside style={{ maxWidth: 1440, margin: '0 auto', padding: '18px 24px', overflowWrap: 'anywhere' }}>
      <h1 style={{ fontSize: 18, fontWeight: 700 }}>{labels.title}</h1>
      <p>{labels.captured}</p><p>{labels.instructions}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
        <label style={{ minWidth: 0 }}>{labels.account} <select value={selected} disabled={busy}
          style={{ maxWidth: '100%' }} onChange={(event) => {
            setSelected(event.target.value); void action('selectPlan', event.target.value);
          }}>{plan.map((person) => <option key={person.key} value={person.key}>{person.name}</option>)}</select></label>
        <label>English / Kiswahili <select value={locale} onChange={(event) => setLocale(event.target.value as 'en' | 'sw')}>
          <option value='en'>English</option><option value='sw'>Kiswahili</option>
        </select></label>
        <button disabled={busy} onClick={() => void action('verifyEmail', selected)}>{labels.verify}</button>
        <button disabled={busy} onClick={() => void action('adopt')}>{labels.check}</button>
        <button disabled={busy || !state.canPrepare || state.prepared} onClick={() => void action('prepare')}>{labels.prepare}</button>
        <button disabled={busy || !state.showWorkspace} onClick={() => void action('loseReplyResponse')}>{labels.lose}</button>
      </div>
      <p><code>{selectedPerson.email}</code></p>
      <p>{labels.ready}: {state.registered}/{state.total}</p><p role='status'>{notice}</p>
    </aside>
    <div className='authentication-layout' style={{ minHeight: 'auto', padding: '0 16px' }}>
      <section className='authentication-panel' style={{ width: 'min(42rem, 100%)', margin: '24px auto' }}>
        <NativeOnboardingExperience origin={origin} locale={locale} messages={messages[locale]}
          onSessionChange={sessionChanged} onSignOut={clearWorkspace} onComplete={() => { void action('adopt'); }} />
      </section>
    </div>
    {state.showWorkspace && <TaxFilingWorkspace controller={controller} labels={workspaceLabels[locale]} locale={locale} />}
  </>;
}

'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ClientConversationFixture } from './client-conversation-fixture';
import { useFixtureVerificationReturn } from './fixture-verification-return';
import { AuthenticationFlow } from '@/features/authentication/authentication-flow';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import type { AccountSetupStatus } from '@/features/authentication/contracts';
import { createConversationController } from '@/features/tax-filing-cases/conversation-controller';
import { conversationLabels } from '@/features/tax-filing-cases/conversation-labels';
import { createConversationHttpClient } from '@/features/tax-filing-cases/conversation-client';
import { CaseConversationWorkspace } from '@/features/tax-filing-cases/conversation-workspace';
import { routing } from '@/localization/routing';
import { createStaffSessionController } from '@/features/staff-session/controller';
import { createStaffSessionHttpPort } from '@/features/staff-session/http-client';
import { StaffSessionPanel } from '@/features/staff-session/session-panel';
import { staffSessionLabels } from '@/features/staff-session/labels';
import '@/features/authentication/layout.css';
import '@/features/authentication/screens.css';

const copy = {
  en: { title: 'Signup and tax filing case test', account: 'Test account', verify: 'Verify this test email',
    captured: 'Verification email is captured here for testing; it is not sent.', check: 'Check account readiness',
    prepare: 'Assign test support roles', instructions: 'Finish setup for each test account. Then sign in as the first founder to prepare support.',
    ready: 'Accounts ready', failed: 'The test action could not be confirmed. Check the current session.',
    lose: 'Lose the next reply response', done: 'Test action completed.',
    warning: 'Show idle warning', expire: 'Expire this test session', absolute: 'Reach the eight-hour test limit',
    loseLock: 'Withhold the next lock response' },
  sw: { title: 'Majaribio ya usajili na jalada la kodi', account: 'Akaunti ya majaribio', verify: 'Thibitisha barua pepe hii ya majaribio',
    captured: 'Barua pepe ya uthibitisho inahifadhiwa hapa kwa majaribio; haitumwi.', check: 'Kagua kama akaunti iko tayari',
    prepare: 'Weka majukumu ya msaada ya majaribio', instructions: 'Kamilisha usanidi wa kila akaunti ya majaribio. Kisha ingia kama mwanzilishi wa kwanza ili kuweka ruhusa za msaada.',
    ready: 'Akaunti zilizo tayari', failed: 'Hatukuweza kuthibitisha hatua ya majaribio. Kagua kipindi cha sasa.',
    lose: 'Usionyeshe matokeo ya jibu linalofuata', done: 'Hatua ya majaribio imekamilika.',
    warning: 'Onyesha onyo la muda wa kutotumia programu', expire: 'Maliza muda wa kipindi hiki cha majaribio',
    absolute: 'Fikisha kipindi cha majaribio kwenye kikomo cha saa nane',
    loseLock: 'Usirudishe majibu ya ombi linalofuata la kufunga' },
};
type FixtureState = { registered: number; total: number; prepared: boolean; taxFilingCaseId: string | null;
  canPrepare: boolean; showWorkspace: boolean; client?: boolean };
const empty: FixtureState = { registered: 0, total: 4, prepared: false, taxFilingCaseId: null, canPrepare: false, showWorkspace: false };

export default function ConnectedAuthCaseFixture({ origin, messages, plan, disposable = false, capturedLinkNavigation = false, capturedVerificationTickets }: {
  origin: string; messages: Record<'en' | 'sw', AuthenticationMessages>;
  plan: { key: string; name: string; email: string }[];
  disposable?: boolean; capturedLinkNavigation?: boolean; capturedVerificationTickets?: Record<string, string>;
}) {
  const controller = useMemo(() => createConversationController(createConversationHttpClient('/api/workspace')), []);
  const staffSession = useMemo(() => createStaffSessionController(createStaffSessionHttpPort('/api/session-policy'), {
    onConceal: () => controller.conceal(),
  }), [controller]);
  const staffState = useSyncExternalStore(staffSession.subscribe, staffSession.getSnapshot, staffSession.getServerSnapshot);
  const [reauthenticationKey, setReauthenticationKey] = useState<number | undefined>(undefined);
  const [locale, setLocale] = useState<'en' | 'sw'>('en');
  const [selected, setSelected] = useState(plan[0].key);
  const [state, setState] = useState(empty);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const session = useRef<string | null>(null);
  const lastKnownSession = useRef<string | null>(null);
  const lastKnownAccount = useRef<string | null>(null);
  const requireNewSession = useRef<string | null>(null);
  const generation = useRef(0);
  const consumeVerificationReturn = useFixtureVerificationReturn();
  const labels = copy[locale];
  const selectedPerson = plan.find((person) => person.key === selected)!;
  const clearWorkspace = useCallback(() => {
    generation.current++; controller.invalidate(); staffSession.conceal(); setBusy(false); setNotice('');
    setState((current) => ({ ...current, showWorkspace: false, canPrepare: false }));
  }, [controller, staffSession]);
  const sessionChanged = useCallback((status: AccountSetupStatus | null) => {
    consumeVerificationReturn(status);
    const key = status?.state === 'authenticated' ? `${status.account.id}:${status.session.id}` : null;
    if (key && lastKnownSession.current && lastKnownSession.current !== key) {
      // A native parent/child rotation can retain its logical sign-in group.
      // Only account changes discard an uncertain lock; the session controller
      // clears same-account lock intent after a server-confirmed new signInId.
      if (status?.state === 'authenticated' && lastKnownAccount.current !== status.account.id) staffSession.invalidate();
      else staffSession.conceal();
      requireNewSession.current = null;
    }
    if (key && status?.state === 'authenticated') {
      lastKnownSession.current = key; lastKnownAccount.current = status.account.id;
    }
    if (!status || status.state === 'signed-out' || !status.setupComplete || session.current !== key) clearWorkspace();
    session.current = key;
  }, [clearWorkspace, consumeVerificationReturn, staffSession]);
  useEffect(() => () => { controller.conceal(); staffSession.conceal(); }, [controller, staffSession]);
  useEffect(() => {
    if (state.client || !state.showWorkspace || !state.taxFilingCaseId || !['ready', 'warning'].includes(staffState.phase)) return;
    if (controller.getSnapshot().taxFilingCaseId === state.taxFilingCaseId) void controller.refresh();
    else void controller.open(state.taxFilingCaseId);
  }, [controller, state.showWorkspace, state.taxFilingCaseId, state.client, staffState.phase, staffState.status?.signInId]);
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
      if ((operation === 'adopt' || operation === 'prepare') && requireNewSession.current
        && lastKnownSession.current === requireNewSession.current) throw new Error('FRESH_SIGN_IN_REQUIRED');
      const response = await fetch('/api/fixture', { method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, cache: 'no-store', redirect: 'error',
        body: JSON.stringify({ operation, ...(key ? { key } : {}) }) });
      if (!response.ok) throw new Error('FIXTURE_UNCONFIRMED');
      const value = await response.json();
      if (started !== generation.current) return;
      if (operation === 'adopt' || operation === 'prepare') {
        setState(value);
        if (value.showWorkspace && !value.client) await staffSession.resume();
      }
      if (['warnSession', 'expireSession', 'expireAbsolute'].includes(operation)) await staffSession.refresh();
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
        {capturedLinkNavigation ? <form method='post' action='/api/fixture-verification'>
          <input type='hidden' name='key' value={selected} />
          <input type='hidden' name='ticket' value={capturedVerificationTickets?.[selected] ?? ''} />
          <button disabled={busy} type='submit'>{labels.verify}</button>
        </form> : <button disabled={busy} onClick={() => void action('verifyEmail', selected)}>{labels.verify}</button>}
        <button disabled={busy} onClick={() => void action('adopt')}>{labels.check}</button>
        <button disabled={busy || !state.canPrepare || state.prepared} onClick={() => void action('prepare')}>{labels.prepare}</button>
        <button disabled={busy || !state.showWorkspace} onClick={() => void action('loseReplyResponse')}>{labels.lose}</button>
        {disposable && <>
          <button disabled={busy || !state.showWorkspace} onClick={() => void action('warnSession')}>{labels.warning}</button>
          <button disabled={busy || !state.showWorkspace} onClick={() => void action('expireSession')}>{labels.expire}</button>
          <button disabled={busy || !state.showWorkspace} onClick={() => void action('expireAbsolute')}>{labels.absolute}</button>
          <button disabled={busy || !state.showWorkspace} onClick={() => void action('loseLockResponse')}>{labels.loseLock}</button>
        </>}
      </div>
      <p><code>{selectedPerson.email}</code></p>
      <p>{labels.ready}: {state.registered}/{state.total}</p><p role='status'>{notice}</p>
    </aside>
    <div className='authentication-layout' style={{ minHeight: 'auto', padding: '0 16px' }}>
      <section className='authentication-panel' style={{ width: 'min(42rem, 100%)', margin: '24px auto' }}>
        <AuthenticationFlow origin={origin} locale={locale} messages={messages[locale]}
          reauthenticationKey={reauthenticationKey}
          onSessionChange={sessionChanged} onSignOut={clearWorkspace} onComplete={() => { void action('adopt'); }} />
      </section>
    </div>
    {state.showWorkspace && !state.client && <StaffSessionPanel controller={staffSession} labels={staffSessionLabels[locale]}
      onReauthenticate={() => {
        requireNewSession.current = lastKnownSession.current;
        clearWorkspace(); setReauthenticationKey(value => (value ?? 0) + 1);
      }} />}
    {state.showWorkspace && state.client && state.taxFilingCaseId
      && <ClientConversationFixture taxFilingCaseId={state.taxFilingCaseId} labels={conversationLabels[locale]} locale={locale} />}
    {state.showWorkspace && !state.client && ['ready', 'warning'].includes(staffState.phase)
      && <CaseConversationWorkspace controller={controller} labels={conversationLabels[locale]} locale={locale} />}
  </>;
}

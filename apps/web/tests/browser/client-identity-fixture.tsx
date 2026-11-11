'use client';

import { useState } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { useTheme } from 'next-themes';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { ClientIdentityPanel } from '@/features/client-identity/panel';
import type { IdentityClient, IdentityReviewState, IdentityStatusResult } from '@/features/client-identity/contracts';
import { IdentityRequestError } from '@/features/client-identity/http-client';
import { intakeLabels } from '@/features/client-account/labels';
import '@/features/client-account/account.css';

const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const firstViewer = 'synthetic-identity-viewer-a';
const secondViewer = 'synthetic-identity-viewer-b';
const scenarios = [
  ['not-submitted', 'Ready: not submitted'],
  ['pending', 'Awaiting review'],
  ['corrections-requested', 'Changes requested'],
  ['approved', 'Historical approval; collection disabled'],
  ['unavailable', 'Unavailable; explicit retry'],
  ['stale-viewer-refresh', 'Hold refresh; switch viewer; release old response'],
] as const;
type Scenario = typeof scenarios[number][0];
type Locale = 'en' | 'sw';

function status(viewerUserId: string, state: IdentityReviewState, locale: Locale): IdentityStatusResult {
  return {
    viewerUserId, taxFilingCaseId: caseId, taxYear: 2026,
    subjectId: state === 'not-submitted' ? null : 'synthetic-identity-subject',
    inputRevision: state === 'not-submitted' ? 0 : 2,
    state,
    submission: state === 'not-submitted' ? null : {
      id: 'synthetic-identity-submission', revision: 2, submittedAt: '2026-11-09T12:00:00.000Z',
      correctionReason: state === 'corrections-requested' ? locale === 'sw'
        ? 'Maelezo ya jaribio la mpangilio. Hii si rekodi halisi ya utambulisho.\n<b>Maandishi haya yanaonekana kama yalivyo.</b>'
        : 'Synthetic layout-review note. This is not a real identity record.\n<b>This remains plain text.</b>' : null,
    },
    collectionEnabled: false, taxDocumentUploadEnabled: false,
  };
}

/** In-memory component data only; no fetch, native credentials or provider port. */
function createFixture(notify: () => void, locale: Locale) {
  let scenario: Scenario = 'not-submitted', viewer = firstViewer, armed = false, recover = false;
  let reads = 0, aborted = 0;
  const held = new Set<() => void>();
  const client: IdentityClient = {
    async read(selectedCase, signal) {
      if (selectedCase !== caseId) throw new IdentityRequestError('INVALID_REQUEST', 400);
      reads++;
      const capturedViewer = viewer, capturedScenario = scenario, shouldHold = armed;
      armed = false;
      const onAbort = () => { aborted++; notify(); };
      signal.addEventListener('abort', onAbort, { once: true });
      notify();
      try {
        if (capturedScenario === 'unavailable' && !recover) throw new IdentityRequestError('IDENTITY_UNAVAILABLE', 503);
        const state = capturedScenario === 'stale-viewer-refresh'
          ? capturedViewer === secondViewer ? 'not-submitted' : shouldHold ? 'approved' : 'pending'
          : capturedScenario === 'unavailable' ? 'not-submitted' : capturedScenario;
        const result = status(capturedViewer, state, locale);
        if (!shouldHold) return result;
        // Deliberately ignores cancellation until released, to test the real
        // controller's stale-generation check rather than a cooperative stub.
        return await new Promise<IdentityStatusResult>(resolve => {
          const release = () => { held.delete(release); resolve(result); notify(); };
          held.add(release); notify();
        });
      } finally { signal.removeEventListener('abort', onAbort); }
    },
  };
  return {
    client,
    snapshot: () => ({ scenario, viewer, reads, aborted, armed, held: held.size }),
    reset(next: Scenario) {
      scenario = next; viewer = firstViewer; armed = false; recover = false;
      for (const release of held) release();
      reads = 0; aborted = 0; notify();
    },
    arm() { armed = true; notify(); },
    switchViewer() { viewer = secondViewer; notify(); return viewer; },
    release() { for (const release of held) release(); },
    allowRetry() { recover = true; notify(); },
  };
}

const controlStyle = { minHeight: '2.75rem', maxWidth: '100%', padding: '.5rem .75rem',
  border: '1px solid var(--border)', borderRadius: '.625rem', color: 'var(--foreground)', background: 'var(--background)' };

function IdentityReview({ locale }: { locale: Locale }) {
  const [, render] = useState(0);
  const [fixture] = useState(() => createFixture(() => render(value => value + 1), locale));
  const [scenario, setScenario] = useState<Scenario>('not-submitted');
  const [viewer, setViewer] = useState(firstViewer);
  const [generation, setGeneration] = useState(0);
  const [denied, setDenied] = useState(false);
  const { resolvedTheme, setTheme } = useTheme();
  const data = fixture.snapshot(), labels = intakeLabels[locale];
  function reset(next: Scenario) {
    fixture.reset(next); setScenario(next); setViewer(firstViewer); setDenied(false);
    setGeneration(value => value + 1);
  }
  return <div className='client-account'>
    <aside aria-label='Synthetic identity fixture controls' style={{ padding: '1rem', borderBottom: '1px solid var(--border)',
      color: 'var(--foreground)', background: 'var(--muted)', fontSize: '.875rem' }}>
      <p><strong>Synthetic component review.</strong> Only the identity panel is real product UI.
        No account session, credential ceremony, database, document or identity provider is used.</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: '.75rem', marginTop: '.75rem' }}>
        <label style={{ display: 'grid', gap: '.25rem', minWidth: 0, maxWidth: '100%' }}>Fixture scenario
          <select data-testid='identity-fixture-scenario' value={scenario} style={controlStyle}
            onChange={event => reset(event.target.value as Scenario)}>
            {scenarios.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <a href={`/${locale === 'en' ? 'sw' : 'en'}/account/intake`} style={controlStyle}>Switch fixture language</a>
        <button type='button' data-testid='identity-fixture-theme' style={controlStyle}
          onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}>Toggle theme</button>
        <button type='button' data-testid='identity-fixture-reset' style={controlStyle} onClick={() => reset(scenario)}>Reset fixture</button>
        {scenario === 'unavailable' && <button type='button' data-testid='identity-fixture-recover' style={controlStyle}
          onClick={() => fixture.allowRetry()}>Allow the next explicit retry</button>}
        {scenario === 'stale-viewer-refresh' && <>
          <button type='button' data-testid='identity-fixture-hold' disabled={data.armed || data.held > 0} style={controlStyle}
            onClick={() => fixture.arm()}>Hold next panel refresh</button>
          <button type='button' data-testid='identity-fixture-switch-viewer' disabled={viewer === secondViewer || data.held === 0}
            style={controlStyle} onClick={() => setViewer(fixture.switchViewer())}>Switch synthetic viewer</button>
          <button type='button' data-testid='identity-fixture-release' disabled={data.held === 0} style={controlStyle}
            onClick={() => fixture.release()}>Release old response</button>
        </>}
      </div>
      <output data-testid='identity-fixture-metrics' style={{ display: 'block', marginTop: '.75rem', overflowWrap: 'anywhere' }}>
        {JSON.stringify({ ...data, accessDenied: denied })}
      </output>
    </aside>
    <main className='account-main' data-testid='identity-fixture-surface'>
      <header className='account-heading'><h1>{labels.title}</h1><p>{labels.description}</p></header>
      <div className='account-sheet'>
        {denied ? <p role='alert' data-testid='identity-fixture-denied'>Synthetic parent access was concealed.</p>
          : <ClientIdentityPanel key={generation} viewerUserId={viewer} taxFilingCaseId={caseId} locale={locale}
            client={fixture.client} onAccessDenied={() => setDenied(true)} />}
      </div>
    </main>
  </div>;
}

export default function ClientIdentityFixture({ locale = 'en' }: { locale?: Locale }) {
  return <NextIntlClientProvider locale={locale} messages={null} timeZone='UTC'>
    <ThemeProvider><IdentityReview locale={locale} /></ThemeProvider>
  </NextIntlClientProvider>;
}

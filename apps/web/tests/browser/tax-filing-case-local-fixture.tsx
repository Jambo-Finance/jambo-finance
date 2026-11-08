'use client';

import { useEffect, useMemo, useState } from 'react';
import { createWorkspaceController } from '@/features/tax-filing-cases/controller';
import { workspaceLabels } from '@/features/tax-filing-cases/copy';
import { createWorkspaceHttpPort } from '@/features/tax-filing-cases/http';
import { TaxFilingWorkspace } from '@/features/tax-filing-cases/workspace';

// Developer-fixture copy only. Product labels retain their owned EN/SW catalogs.
// Draft pairs were pre-thought with the project language skill; no native approval.
const copy = {
  en: { heading: 'Local database review · synthetic accounts', account: 'Review account',
    open: 'Open workspace', detail: 'Messages are saved in the local database. No email is sent.',
    revoke: 'Revoke this test session', lose: 'Lose the next reply response',
    armed: 'The next reply will be saved, but its first response will be withheld to test retry behavior.',
    revoked: 'The test session was revoked. Open another review account to continue.',
    failed: 'The review action could not be completed.' },
  sw: { heading: 'Ukaguzi wa hifadhidata ya ndani · akaunti za majaribio', account: 'Akaunti ya majaribio',
    open: 'Fungua sehemu ya kazi', detail: 'Ujumbe unahifadhiwa kwenye hifadhidata ya ndani. Hakuna barua pepe inayotumwa.',
    revoke: 'Batilisha kipindi hiki cha majaribio', lose: 'Usionyeshe matokeo ya jibu linalofuata',
    armed: 'Jibu linalofuata litahifadhiwa, lakini matokeo yake ya kwanza hayataonyeshwa ili kujaribu kutuma tena.',
    revoked: 'Kipindi cha majaribio kimebatilishwa. Fungua akaunti nyingine ya majaribio ili kuendelea.',
    failed: 'Hatua ya majaribio haikuweza kukamilishwa.' },
};

export default function LocalTaxFilingCaseFixture({ taxFilingCaseId, accounts }: {
  taxFilingCaseId: string; accounts: { key: string; name: string }[];
}) {
  const controller = useMemo(() => createWorkspaceController(createWorkspaceHttpPort('/api/workspace')), []);
  const [account, setAccount] = useState(accounts[0].key);
  const [locale, setLocale] = useState<'en' | 'sw'>('en');
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const labels = copy[locale];
  useEffect(() => { void controller.open(taxFilingCaseId); return () => controller.conceal(); }, [controller, taxFilingCaseId]);
  useEffect(() => { document.documentElement.lang = locale === 'sw' ? 'sw-TZ' : 'en'; }, [locale]);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);

  async function fixture(operation: 'login' | 'revoke' | 'loseReplyResponse') {
    setBusy(true); setNotice('');
    if (operation !== 'loseReplyResponse') controller.invalidate();
    try {
      const result = await fetch('/api/fixture', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, redirect: 'error', cache: 'no-store',
        body: JSON.stringify({ operation, ...(operation === 'login' ? { account } : {}) }) });
      if (!result.ok) throw new Error('FIXTURE_ACTION_FAILED');
      if (operation === 'login') await controller.open(taxFilingCaseId);
      else if (operation === 'revoke') { await controller.refresh(); setNotice(labels.revoked); }
      else setNotice(labels.armed);
    } catch { setNotice(labels.failed); }
    finally { setBusy(false); }
  }

  return <>
    <aside style={{ margin: '0 auto', maxWidth: 1440, padding: '18px 24px', borderBottom: '1px solid var(--border)' }}>
      <h1 style={{ fontSize: 18, fontWeight: 700 }}>{labels.heading}</h1>
      <p>{labels.detail}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16 }}>
        <label>{labels.account} <select disabled={busy} value={account} onChange={(event) => {
          controller.invalidate(); setAccount(event.target.value);
        }}>
          {accounts.map((person) => <option key={person.key} value={person.key}>{person.name}</option>)}
        </select></label>
        <button disabled={busy} onClick={() => void fixture('login')}>{labels.open}</button>
        <label>English / Kiswahili <select value={locale} onChange={(event) => setLocale(event.target.value as 'en' | 'sw')}>
          <option value='en'>English</option><option value='sw'>Kiswahili</option>
        </select></label>
        <label aria-label={locale === 'sw' ? 'Mwonekano' : 'Theme'}><select value={theme} onChange={(event) => setTheme(event.target.value as 'light' | 'dark')}>
          <option value='light'>{locale === 'sw' ? 'Mwanga' : 'Light'}</option>
          <option value='dark'>{locale === 'sw' ? 'Giza' : 'Dark'}</option>
        </select></label>
        <button disabled={busy} onClick={() => void fixture('loseReplyResponse')}>{labels.lose}</button>
        <button disabled={busy} onClick={() => void fixture('revoke')}>{labels.revoke}</button>
      </div>
      <p role='status'>{notice}</p>
    </aside>
    <TaxFilingWorkspace controller={controller} labels={workspaceLabels[locale]} locale={locale} />
  </>;
}

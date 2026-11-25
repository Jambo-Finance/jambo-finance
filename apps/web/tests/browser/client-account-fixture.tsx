'use client';

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { NextIntlClientProvider } from 'next-intl';
import { z } from 'zod';
import type { Locale } from '@/localization/routing';
import { Button } from '@/components/controls/button';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { ClientAccountProvider, useClientAccount } from '@/features/client-account/context';
import { ClientAccountFrame } from '@/features/client-account/frame';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import { clientAccountLabels, intakeLabels } from '@/features/client-account/labels';
import { createIntakeClient } from '@/features/client-account/intake-client';
import { accountSettingsLabels } from '@/features/account-settings/labels';
import { PracticeW2Step } from '@/features/client-account/practice-w-2';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import en from '../../message-catalogs/en.json';
import sw from '../../message-catalogs/sw.json';

const messages = { en, sw };

/** Real product composition; the runner substitutes only its HTTP responses. */
export function ClientAccountFixtureLayout({ children, locale, origin, authenticationMessages, jointCasePath, guidedCasePath, guidedPreview, questionsOnly }: {
  children: ReactNode;
  locale: Locale;
  origin: string;
  authenticationMessages: AuthenticationMessages;
  jointCasePath?: string;
  guidedCasePath?: string;
  guidedPreview?: boolean;
  questionsOnly?: boolean;
}) {
  const pathname = usePathname();
  const jointCase = jointCasePath && pathname === `/${locale}${jointCasePath}`;
  const guidedCase = guidedCasePath && pathname === `/${locale}${guidedCasePath}`;
  const navigation = messages[locale].LocaleNavigation;
  const theme = messages[locale].ThemeSwitch;
  return <NextIntlClientProvider locale={locale} messages={null} timeZone='UTC'>
    <ThemeProvider>
      <ClientAccountProvider locale={locale} origin={origin} labels={clientAccountLabels[locale]}
        intake={guidedCasePath ? createIntakeClient(undefined, { allowGuidedAnswers: true }) : undefined}
        settingsLabels={accountSettingsLabels[locale]} intakeLabels={intakeLabels[locale]}
        authenticationMessages={authenticationMessages} navigationLabels={{ home: navigation.home,
          language: navigation.label, toNight: theme.toNight, toDay: theme.toDay }}>
        <div data-joint-preview={jointCase ? '' : undefined} data-guided-preview={guidedCase ? '' : undefined}
          data-guided-navigation={guidedPreview ? '' : undefined}>
          <ClientAccountFrame intakePresentation={questionsOnly ? 'questions-only' : guidedCase ? 'guided' : undefined}>{children}</ClientAccountFrame>
        </div>
      </ClientAccountProvider>
    </ThemeProvider>
  </NextIntlClientProvider>;
}

/** A route marker only: no native sign-in/reset ceremony is simulated here. */
export function SyntheticDestination({ destination }: { destination: string }) {
  return <main data-fixture-destination={destination}><code>{destination}</code></main>;
}

export function PracticeW2Fixture({ scannerAssetPath, uploadPath }: { scannerAssetPath: string; uploadPath: string }) {
  const { locale, controller, state } = useClientAccount();
  return <PracticeW2Step locale={locale} scannerAssetPath={scannerAssetPath}
    check={async ({ requestId, file, section, boxOne, boxOneSource }, signal) => {
      const caseId = controller.intake.getSnapshot().intake?.taxFilingCaseId;
      const viewer = state.profile?.viewer;
      if (!caseId || !viewer) return { outcome: 'blocked' };
      // Only the isolated browser fixture carries small, synthetic byte payloads in JSON.
      if (file.size < 1 || file.size > 256 * 1024) return { outcome: 'rejected' };
      const bytes = new Uint8Array(await file.arrayBuffer());
      const checksum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const sha256 = Array.from(checksum, byte => byte.toString(16).padStart(2, '0')).join('');
      signal.throwIfAborted();
      let binary = '';
      for (let index = 0; index < bytes.length; index += 16384) {
        binary += String.fromCharCode(...bytes.subarray(index, index + 16384));
      }
      const response = await fetch(uploadPath, { method: 'POST', signal, cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          requestId, caseId, userId: viewer.userId, sessionId: viewer.sessionId,
          contentType: file.type, sizeBytes: bytes.length, sha256, fileData: btoa(binary), section, boxOne, boxOneSource,
        }) });
      if (response.status === 403) return { outcome: 'blocked' };
      if ([400, 409].includes(response.status)) return { outcome: 'rejected' };
      if (!response.ok) throw new Error('Practice file receipt is unconfirmed');
      const receipt = await response.json();
      if (receipt.state !== 'received' || receipt.sha256 !== sha256 || receipt.sizeBytes !== bytes.length
        || typeof receipt.versionId !== 'string' || receipt.versionId.length !== 36) {
        throw new Error('Practice file receipt did not match the upload');
      }
      return { outcome: 'received', versionId: receipt.versionId };
    }} />;
}

const practiceStaffCopy = {
  en: {
    review: 'Review the W-2', queue: 'Preparation queue', sampleOnly: 'Practice case with sample files.',
    loading: 'Loading the practice case…', denied: 'You don’t have access to this page.',
    unavailable: 'We couldn’t load the practice case. Refresh to try again.',
    photoUnavailable: 'We couldn’t open that W-2 photo. Refresh to try again.',
    changed: 'The practice case changed. Refresh before continuing.',
    unconfirmed: 'We couldn’t confirm the update. Refresh to check its status.',
    refresh: 'Refresh', caseLabel: 'Tax filing case', current: 'Current file receipt', received: 'Received',
    pendingSafety: 'Waiting for the practice safety check', clearedSafety: 'Practice safety check complete',
    history: 'File history', version: 'Version', noFile: 'No W-2 has arrived yet.',
    request: 'Request a clearer page', approve: 'Approve the replacement',
    openFile: 'View this W-2', photo: 'The selected W-2 version', readings: 'Reviewer readings',
    boxOne: 'Box 1', boxTen: 'Box 10', chooseReading: 'Choose a reading',
    blank: 'Blank', unreadable: 'Unreadable', zero: 'Printed 0.00',
    originalRequested: 'Version that needs a clearer page', approvedVersion: 'Version approved in this practice case',
    noQueue: 'No cases have been handed off for preparation.',
    status: {
      collecting: 'Collecting documents', 'correction-requested': 'Clearer page requested',
      'replacement-received': 'Replacement received', approved: 'Replacement approved',
      'handed-off': 'Ready for preparation',
    },
  },
  sw: {
    review: 'Kagua fomu ya W-2', queue: 'Foleni ya maandalizi', sampleOnly: 'Jalada la mazoezi lenye faili za mfano.',
    loading: 'Jalada la mazoezi linapakiwa…', denied: 'Huna ruhusa ya kufungua ukurasa huu.',
    unavailable: 'Jalada la mazoezi halikupakiwa. Pakia upya ili ujaribu tena.',
    photoUnavailable: 'Hatukuweza kufungua picha hiyo ya W-2. Pakia upya ili ujaribu tena.',
    changed: 'Jalada la mazoezi limebadilika. Pakia upya kabla ya kuendelea.',
    unconfirmed: 'Hatukuweza kuthibitisha mabadiliko. Pakia upya ili uangalie hali yake.',
    refresh: 'Pakia upya', caseLabel: 'Jalada la tax', current: 'Uthibitisho wa kupokea faili la sasa', received: 'Imepokelewa',
    pendingSafety: 'Inasubiri ukaguzi wa usalama wa mazoezi', clearedSafety: 'Ukaguzi wa usalama wa mazoezi umekamilika',
    history: 'Historia ya faili', version: 'Toleo', noFile: 'Bado hatujapokea fomu ya W-2.',
    request: 'Omba ukurasa unaosomeka vizuri', approve: 'Idhinisha faili jipya',
    openFile: 'Tazama fomu hii ya W-2', photo: 'Toleo lililochaguliwa la fomu ya W-2', readings: 'Matokeo ya ukaguzi',
    boxOne: 'Kisanduku cha 1', boxTen: 'Kisanduku cha 10', chooseReading: 'Chagua hali ya kisanduku',
    blank: 'Hakijajazwa', unreadable: 'Hakikisomeki', zero: 'Kimeandikwa 0.00',
    originalRequested: 'Toleo lenye ukurasa unaohitaji picha inayoonekana vizuri', approvedVersion: 'Toleo lililoidhinishwa katika mazoezi haya',
    noQueue: 'Hakuna majalada yaliyokabidhiwa kwa ajili ya maandalizi.',
    status: {
      collecting: 'Kukusanya nyaraka', 'correction-requested': 'Ukurasa unaosomeka vizuri umeombwa',
      'replacement-received': 'Faili jipya limepokelewa', approved: 'Faili jipya limeidhinishwa',
      'handed-off': 'Tayari kuandaliwa',
    },
  },
} as const;

const practiceStaffReadings = z.object({
  boxOne: z.enum(['unreadable', '0.00']),
  boxTen: z.enum(['blank', 'unreadable']),
});

const practiceStaffVersion = z.object({
  versionId: z.uuid(), documentId: z.string().regex(/^[a-f0-9]{64}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), sizeBytes: z.number().int().min(1).max(256 * 1024), contentType: z.string(),
  state: z.literal('received'), safety: z.enum(['pending', 'simulated-safe']),
  reviewerObservations: practiceStaffReadings.extend({ actor: z.literal('reviewer') }).optional(),
});

const practiceStaffImageType = z.enum(['image/jpeg', 'image/png']);
const practiceStaffFile = practiceStaffVersion.pick({
  versionId: true, documentId: true, sha256: true, sizeBytes: true,
}).extend({ contentType: practiceStaffImageType, fileData: z.base64().max(349_528) });

const practiceStaffCase = z.object({
  caseId: z.uuid(),
  status: z.enum(['collecting', 'correction-requested', 'replacement-received', 'approved', 'handed-off']),
  currentVersionId: z.uuid().nullable(),
  versions: z.array(practiceStaffVersion),
  correction: z.object({ id: z.uuid(), versionId: z.uuid(), reason: z.literal('clearer-page') }).nullable(),
  approvedVersionId: z.uuid().nullable(),
});

const practiceStaffQueue = z.object({
  cases: z.array(z.object({ caseId: z.uuid(), versionId: z.uuid(), handoffId: z.uuid() })).max(1),
});

type PracticeStaffAction =
  | { operation: 'file'; version: z.infer<typeof practiceStaffVersion> }
  | { operation: 'request-correction' | 'approve-replacement'; versionId: string; observations: z.infer<typeof practiceStaffReadings> };
type PracticeStaffState =
  | { phase: 'loading' | 'denied' | 'unavailable' | 'photoUnavailable' | 'changed' | 'unconfirmed' }
  | { phase: 'review'; value: z.infer<typeof practiceStaffCase> }
  | { phase: 'queue'; value: z.infer<typeof practiceStaffQueue> };
type PracticeJointStaffProps = { apiPath: string; caseId: string; locale: Locale; view?: 'review' | 'queue' };

/** Test-only Staff view. The relay determines the actor and grants on every request. */
export function PracticeJointStaffFixture(props: PracticeJointStaffProps) {
  return <PracticeJointStaffView key={JSON.stringify([props.apiPath, props.caseId, props.view])} {...props} />;
}

function PracticeJointStaffView({ apiPath, caseId, locale, view = 'review' }: PracticeJointStaffProps) {
  const copy = practiceStaffCopy[locale];
  const request = useRef<AbortController | null>(null);
  const photoUrl = useRef<string | null>(null);
  const [state, setState] = useState<PracticeStaffState>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [photo, setPhoto] = useState<{ url: string; versionId: string; ready: boolean; boxOne: string; boxTen: string } | null>(null);
  const revokePhoto = useCallback(() => {
    if (photoUrl.current) URL.revokeObjectURL(photoUrl.current);
    photoUrl.current = null;
  }, []);
  const readOrUpdate = useCallback(async (action?: PracticeStaffAction) => {
    if (document.visibilityState !== 'visible' || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    revokePhoto();
    setPhoto(null);
    setBusy(Boolean(action));
    if (!action) setState({ phase: 'loading' });
    const signal = controller.signal;
    const fileAction = action?.operation === 'file' ? action : null;
    const mutation = action && action.operation !== 'file' ? action : null;
    const failure = fileAction ? 'photoUnavailable' : mutation ? 'unconfirmed' : 'unavailable';
    try {
      const endpoint = new URL(apiPath, window.location.origin);
      if (!mutation) {
        endpoint.searchParams.set('operation', fileAction ? 'file' : view === 'review' ? 'case' : 'queue');
        endpoint.searchParams.set('caseId', caseId);
        if (fileAction) endpoint.searchParams.set('versionId', fileAction.version.versionId);
      }
      const response = await fetch(endpoint, {
        mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', signal,
        ...(mutation ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...mutation, caseId }) } : {}),
      });
      signal.throwIfAborted();
      if ([401, 403, 404].includes(response.status)) {
        setState({ phase: 'denied' });
        return;
      }
      if (!response.ok) {
        setState({ phase: response.status === 409 ? 'changed' : failure });
        return;
      }
      const input: unknown = await response.json();
      signal.throwIfAborted();
      if (fileAction) {
        const result = practiceStaffFile.safeParse(input);
        const version = fileAction.version;
        if (!result.success || result.data.versionId !== version.versionId || result.data.documentId !== version.documentId
          || result.data.contentType !== version.contentType || result.data.sha256 !== version.sha256
          || result.data.sizeBytes !== version.sizeBytes) throw new Error('The practice file receipt changed.');
        const bytes = Uint8Array.from(atob(result.data.fileData), character => character.charCodeAt(0));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        signal.throwIfAborted();
        if (bytes.length !== version.sizeBytes || sha256 !== version.sha256) throw new Error('The practice file bytes changed.');
        const url = URL.createObjectURL(new Blob([bytes], { type: result.data.contentType }));
        photoUrl.current = url;
        setPhoto({ url, versionId: version.versionId, ready: false, boxOne: '', boxTen: '' });
        return;
      }
      if (view === 'queue') {
        const result = practiceStaffQueue.safeParse(input);
        if (!result.success || result.data.cases.some(item => item.caseId !== caseId)) {
          setState({ phase: failure });
          return;
        }
        setState({ phase: 'queue', value: result.data });
        return;
      }
      const result = practiceStaffCase.safeParse(input);
      if (!result.success || result.data.caseId !== caseId) {
        setState({ phase: failure });
        return;
      }
      setState({ phase: 'review', value: result.data });
    } catch {
      if (!signal.aborted) setState({ phase: failure });
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }, [apiPath, caseId, revokePhoto, view]);

  useEffect(() => {
    function checkAdmission() {
      if (document.visibilityState === 'visible') {
        void readOrUpdate();
      } else {
        request.current?.abort();
        request.current = null;
        revokePhoto();
        setPhoto(null);
        setBusy(false);
        setState({ phase: 'loading' });
      }
    }
    checkAdmission();
    document.addEventListener('visibilitychange', checkAdmission);
    return () => {
      document.removeEventListener('visibilitychange', checkAdmission);
      request.current?.abort();
      request.current = null;
      revokePhoto();
    };
  }, [readOrUpdate, revokePhoto]);

  const review = state.phase === 'review' ? state.value : null;
  const current = review?.versions.find(item => item.versionId === review.currentVersionId);
  const currentPhoto = photo && photo.versionId === current?.versionId ? photo : null;
  const readings = practiceStaffReadings.safeParse(currentPhoto?.ready ? currentPhoto : null);
  const operation = review?.status === 'collecting' ? 'request-correction'
    : review?.status === 'replacement-received' ? 'approve-replacement' : null;
  return <main aria-labelledby='practice-joint-staff-heading' className='mx-auto grid max-w-2xl gap-4 px-4 py-6'>
    <h1 id='practice-joint-staff-heading' data-joint-staff-heading className='text-2xl font-semibold'>{copy[view]}</h1>
    {state.phase === 'loading' && <p role='status'>{copy.loading}</p>}
    {state.phase === 'denied' && <p role='alert' data-joint-staff-denied>{copy.denied}</p>}
    {(state.phase === 'unavailable' || state.phase === 'photoUnavailable' || state.phase === 'changed' || state.phase === 'unconfirmed')
      && <div className='grid justify-items-start gap-2'>
      <p role='alert'>{copy[state.phase]}</p>
      <Button variant='secondary' onClick={() => { void readOrUpdate(); }}>{copy.refresh}</Button>
    </div>}
    {review && <section data-joint-staff-review data-case-id={review.caseId} data-status={review.status} aria-busy={busy} className='grid gap-3'>
      <p className='text-sm text-muted-foreground'>{copy.sampleOnly}</p>
      <p>{copy.caseLabel} · <CaseReference value={review.caseId} /></p>
      <p role='status'>{copy.status[review.status]}</p>
      {current ? <div data-joint-staff-current data-version-id={current.versionId} data-document-id={current.documentId}
        data-receipt-state={current.state} data-safety={current.safety}
        className='rounded-lg border border-border bg-muted p-3'>
        <h2 className='font-semibold'>{copy.current}</h2>
        <p>{copy.received} · {copy.version} <CaseReference value={current.versionId} /></p>
        <p className='text-sm text-muted-foreground'>{current.safety === 'pending' ? copy.pendingSafety : copy.clearedSafety}</p>
        {current.safety === 'simulated-safe' && practiceStaffImageType.safeParse(current.contentType).success && !currentPhoto
          && <Button data-joint-staff-open-file data-version-id={current.versionId} disabled={busy} variant='secondary'
            className='mt-2' onClick={() => { void readOrUpdate({ operation: 'file', version: current }); }}>{copy.openFile}</Button>}
        {currentPhoto && <>
          {/* The test fixture previews verified bytes through a short-lived local Blob URL. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img data-joint-staff-photo data-version-id={currentPhoto.versionId} src={currentPhoto.url} alt={copy.photo}
            className='mt-2 max-h-96 max-w-full object-contain'
            onLoad={() => setPhoto(value => value?.url === currentPhoto.url ? { ...value, ready: true } : value)}
            onError={() => {
              if (photoUrl.current !== currentPhoto.url) return;
              revokePhoto();
              setPhoto(null);
              setState({ phase: 'photoUnavailable' });
            }} />
          {operation && currentPhoto.ready && <fieldset disabled={busy} className='grid gap-2'>
            <legend>{copy.readings}</legend>
            <label htmlFor='practice-joint-staff-box-one'>{copy.boxOne}</label>
            <select id='practice-joint-staff-box-one' data-joint-staff-box-one value={currentPhoto.boxOne} onChange={event => {
              setPhoto({ ...currentPhoto, boxOne: event.currentTarget.value });
            }}>
              <option value=''>{copy.chooseReading}</option>
              <option value='unreadable'>{copy.unreadable}</option>
              <option value='0.00'>{copy.zero}</option>
            </select>
            <label htmlFor='practice-joint-staff-box-ten'>{copy.boxTen}</label>
            <select id='practice-joint-staff-box-ten' data-joint-staff-box-ten value={currentPhoto.boxTen} onChange={event => {
              setPhoto({ ...currentPhoto, boxTen: event.currentTarget.value });
            }}>
              <option value=''>{copy.chooseReading}</option>
              <option value='blank'>{copy.blank}</option>
              <option value='unreadable'>{copy.unreadable}</option>
            </select>
          </fieldset>}
        </>}
      </div> : <p>{copy.noFile}</p>}
      {review.correction && <p data-joint-staff-correction data-version-id={review.correction.versionId}>
        {copy.originalRequested} · <CaseReference value={review.correction.versionId} /></p>}
      {review.approvedVersionId && <p data-joint-staff-approved data-version-id={review.approvedVersionId}>
        {copy.approvedVersion} · <CaseReference value={review.approvedVersionId} /></p>}
      {review.versions.length > 0 && <div>
        <h2 className='font-semibold'>{copy.history}</h2>
        <ul data-joint-staff-history className='grid gap-1'>
          {review.versions.map(item => <li key={item.versionId} data-joint-staff-version data-version-id={item.versionId} data-document-id={item.documentId}>
            {copy.version} <CaseReference value={item.versionId} /> · {copy.received}
            {item.reviewerObservations && <p data-joint-staff-observation data-version-id={item.versionId}
              data-actor={item.reviewerObservations.actor} data-box-one={item.reviewerObservations.boxOne}
              data-box-ten={item.reviewerObservations.boxTen}>
              {copy.boxOne} · {item.reviewerObservations.boxOne === '0.00' ? copy.zero : copy.unreadable}
              {' · '}{copy.boxTen} · {copy[item.reviewerObservations.boxTen]}
            </p>}
          </li>)}
        </ul>
      </div>}
      {current?.safety === 'simulated-safe' && operation && <Button disabled={busy || !readings.success}
        data-joint-staff-request-correction={operation === 'request-correction' ? '' : undefined}
        data-joint-staff-approve={operation === 'approve-replacement' ? '' : undefined} className='justify-self-start'
        onClick={() => {
          if (readings.success) void readOrUpdate({ operation, versionId: current.versionId, observations: readings.data });
        }}>{operation === 'request-correction' ? copy.request : copy.approve}</Button>}
    </section>}
    {state.phase === 'queue' && <section data-joint-staff-queue className='grid gap-3'>
      <p className='text-sm text-muted-foreground'>{copy.sampleOnly}</p>
      {state.value.cases.length === 0 ? <p>{copy.noQueue}</p> : <ul className='grid gap-2'>
        {state.value.cases.map(item => <li key={item.handoffId} data-joint-staff-queue-case data-case-id={item.caseId}
          data-version-id={item.versionId} data-handoff-id={item.handoffId} className='rounded-lg border border-border bg-muted p-3'>
          <p className='font-semibold'>{copy.caseLabel} · <CaseReference value={item.caseId} /></p>
          <p>{copy.status['handed-off']} · {copy.version} <CaseReference value={item.versionId} /></p>
        </li>)}
      </ul>}
    </section>}
    {(state.phase === 'review' || state.phase === 'queue') && <Button data-joint-staff-refresh variant='secondary'
      disabled={busy} className='justify-self-start' onClick={() => { void readOrUpdate(); }}>{copy.refresh}</Button>}
  </main>;
}

export { ClientAccountHome as default } from '@/features/client-account/home';

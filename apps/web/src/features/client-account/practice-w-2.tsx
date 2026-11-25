'use client';

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import { TextField } from '@/components/controls/text-field';
import type { Locale } from '@/localization/routing';
import { PracticeW2PhotoPreview } from './practice-w-2-preview';

const sections = ['identity', 'wages', 'other', 'stateLocal'] as const;
type Section = typeof sections[number];
type BoxOneSource = 'blank' | 'unreadable';
const supportedFiles = ['application/pdf', 'image/jpeg', 'image/png'];

export type PracticeW2Check = {
  requestId: string;
  file: File;
  section: Section | null;
  boxOne: string | null;
  boxOneSource?: BoxOneSource;
};

type PracticeW2Result = { outcome: 'received'; versionId: string }
  | { outcome: 'blocked' | 'rejected' };

type PracticeW2Status = PracticeW2Result['outcome'] | 'sending' | 'retry' | null;

const copy = {
  en: {
    heading: 'Practice W-2',
    sampleOnly: 'Use a made-up W-2 for this practice step.',
    chooseFile: 'Choose a PDF or photo',
    takePhoto: 'Take a photo',
    originalPhoto: 'Original W-2 photo',
    openPdf: 'Open original PDF',
    removeFile: 'Remove file',
    unsupported: 'Choose a PDF, JPEG or PNG file.',
    imageError: 'This photo could not open. Choose another file or take a new photo.',
    checkTitle: 'Can you read the filled boxes?',
    sections: {
      identity: 'Name, employer and tax year',
      wages: 'Wages and taxes withheld (boxes 1–6)',
      other: 'Other entries (boxes 7–14), if filled in',
      stateLocal: 'State and local entries (boxes 15–20), if filled in',
    },
    readable: 'I can read them',
    issue: 'Something is hard to read',
    whichSection: 'Which section is hard to read?',
    chooseSection: 'Choose a section',
    boxOne: 'Box 1 wages from the original (optional)',
    boxOneHint: 'Enter the printed amount if you can read it.',
    boxOneSource: 'Box 1 on the original',
    boxOneAmount: 'Enter the amount (optional)',
    boxOneBlank: 'Blank on the original',
    boxOneUnreadable: 'I can’t read Box 1',
    continue: 'Send practice W-2',
    retry: 'Retry with this file',
    interrupted: 'We couldn’t confirm the file arrived. Retry with the same file.',
    blocked: 'The practice ID check needs approval before you can send a file.',
    rejected: 'We couldn’t accept this practice file. Choose a different file.',
    sending: 'Sending the practice file…',
    complete: 'Practice file received. Safety check pending.',
    reference: 'Receipt reference',
  },
  sw: {
    heading: 'Jaribio la fomu ya W-2',
    sampleOnly: 'Tumia fomu ya W-2 ya mfano kwa jaribio hili.',
    chooseFile: 'Chagua PDF au picha',
    takePhoto: 'Piga picha',
    originalPhoto: 'Picha asili ya fomu ya W-2',
    openPdf: 'Fungua PDF asili',
    removeFile: 'Ondoa faili',
    unsupported: 'Chagua faili la PDF, JPEG au PNG.',
    imageError: 'Picha hii haikufunguka. Chagua faili lingine au piga picha mpya.',
    checkTitle: 'Je, unaweza kusoma taarifa zilizojazwa?',
    sections: {
      identity: 'Jina, mwajiri na mwaka wa tax',
      wages: 'Mishahara na tax iliyokatwa (visanduku 1–6)',
      other: 'Taarifa nyingine (visanduku 7–14), kama zimejazwa',
      stateLocal: 'Taarifa za jimbo na za eneo (visanduku 15–20), kama zimejazwa',
    },
    readable: 'Ninaweza kuzisoma',
    issue: 'Baadhi ya taarifa ni ngumu kusoma',
    whichSection: 'Ni sehemu gani ngumu kusoma?',
    chooseSection: 'Chagua sehemu',
    boxOne: 'Mishahara kwenye kisanduku cha 1 katika fomu asili (si lazima)',
    boxOneHint: 'Andika kiasi kilicho kwenye fomu ukikiweza kukisoma.',
    boxOneSource: 'Kisanduku cha 1 kwenye fomu asili',
    boxOneAmount: 'Andika kiasi (si lazima)',
    boxOneBlank: 'Hakijajazwa kwenye fomu asili',
    boxOneUnreadable: 'Siwezi kusoma kilichoandikwa kwenye kisanduku hiki',
    continue: 'Tuma fomu ya W-2 ya mfano',
    retry: 'Jaribu tena kwa faili hili',
    interrupted: 'Hatukuweza kuthibitisha kama faili limefika. Jaribu tena kwa faili hilohilo.',
    blocked: 'Utambulisho katika jaribio lazima uidhinishwe kabla ya kutuma faili.',
    rejected: 'Hatukuweza kupokea faili hili la mfano. Chagua faili lingine.',
    sending: 'Tunatuma faili la mfano…',
    complete: 'Tumepokea faili la mfano. Ukaguzi wa usalama bado haujafanyika.',
    reference: 'Namba ya kumbukumbu',
  },
} as const;

export function PracticeW2Step({ locale, scannerAssetPath, check }: {
  locale: Locale;
  scannerAssetPath: string;
  check: (input: PracticeW2Check, signal: AbortSignal) => Promise<PracticeW2Result>;
}) {
  const labels = copy[locale];
  const objectUrl = useRef<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const activeCheck = useRef<AbortController | null>(null);
  const [selection, setSelection] = useState<{ file: File; url: string; requestId: string } | null>(null);
  const [fileError, setFileError] = useState('');
  const [readability, setReadability] = useState<'readable' | 'issue' | null>(null);
  const [section, setSection] = useState<Section | ''>('');
  const [boxOne, setBoxOne] = useState<{ amount: string; source: BoxOneSource | '' }>({ amount: '', source: '' });
  const [status, setStatus] = useState<PracticeW2Status>(null);
  const [versionId, setVersionId] = useState<string | null>(null);

  useEffect(() => () => {
    activeCheck.current?.abort();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
  }, []);

  function resetReview() {
    activeCheck.current?.abort();
    activeCheck.current = null;
    setFileError('');
    setReadability(null);
    setSection('');
    setBoxOne({ amount: '', source: '' });
    setStatus(null);
    setVersionId(null);
  }

  function pickFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    if (!supportedFiles.includes(file.type)) {
      setFileError(labels.unsupported);
      return;
    }
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    const url = URL.createObjectURL(file);
    objectUrl.current = url;
    setSelection({ file, url, requestId: window.crypto.randomUUID() });
    resetReview();
  }

  function removeFile() {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
    setSelection(null);
    resetReview();
    picker.current?.focus();
  }

  function changeReadability(value: 'readable' | 'issue') {
    setReadability(value);
    setSection('');
    setBoxOne({ amount: '', source: '' });
  }

  const canCheck = Boolean(selection && (readability === 'readable'
    ? fileError !== labels.imageError : readability === 'issue' && section));
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selection || !canCheck || activeCheck.current || status === 'received' || status === 'rejected') return;
    const controller = new AbortController();
    activeCheck.current = controller;
    const { signal } = controller;
    const flagged = readability === 'issue' && section ? section : null;
    setStatus('sending');
    try {
      const result = await check({
        requestId: selection.requestId,
        file: selection.file,
        section: flagged,
        boxOne: flagged === 'wages' ? boxOne.amount.trim() || null : null,
        ...(flagged === 'wages' && boxOne.source ? { boxOneSource: boxOne.source } : {}),
      }, signal);
      if (signal.aborted) return;
      if (result.outcome === 'received') setVersionId(result.versionId);
      setStatus(result.outcome);
    } catch {
      if (!signal.aborted) setStatus('retry');
    } finally {
      if (activeCheck.current === controller) activeCheck.current = null;
    }
  }

  return <form className='account-intake-form' aria-labelledby='practice-w2-heading'
    data-practice-w2 onSubmit={submit}>
    <h2 id='practice-w2-heading'>{labels.heading}</h2>
    <p>{labels.sampleOnly}</p>
    <div className='account-intake-field'>
      <label htmlFor='practice-w2-file'>{labels.chooseFile}</label>
      <input id='practice-w2-file' ref={picker} type='file'
        accept='application/pdf,image/jpeg,image/png' onChange={pickFile} />
    </div>
    <div className='account-intake-field'>
      <label htmlFor='practice-w2-camera'>{labels.takePhoto}</label>
      <input id='practice-w2-camera' type='file' accept='image/jpeg,image/png'
        capture='environment' onChange={pickFile} />
    </div>
    {fileError && <p role='alert' className='account-status' data-tone='error'>{fileError}</p>}
    {selection && <>
      {selection.file.type === 'application/pdf'
        ? <Button asChild variant='secondary'><a data-practice-pdf href={selection.url} target='_blank'
            rel='noreferrer'>{labels.openPdf}</a></Button>
        : <PracticeW2PhotoPreview key={selection.url} locale={locale} assetPath={scannerAssetPath}
            url={selection.url} alt={labels.originalPhoto} onImageError={() => setFileError(labels.imageError)} />}
      <Button type='button' variant='secondary' onClick={removeFile}>{labels.removeFile}</Button>
      <fieldset className='grid gap-2' disabled={status === 'sending' || status === 'retry' || status === 'received'}>
        <legend>{labels.checkTitle}</legend>
        <ul className='list-disc ps-5'>
          {sections.map(area => <li key={area}>{labels.sections[area]}</li>)}
        </ul>
        <label className='flex min-h-11 items-center gap-2'>
          <input type='radio' name='practice-w2-readability' value='readable'
            checked={readability === 'readable'} onChange={() => changeReadability('readable')} />
          {labels.readable}
        </label>
        <label className='flex min-h-11 items-center gap-2'>
          <input type='radio' name='practice-w2-readability' value='issue'
            checked={readability === 'issue'} onChange={() => changeReadability('issue')} />
          {labels.issue}
        </label>
        {readability === 'issue' && <div className='account-intake-field'>
          <label htmlFor='practice-w2-section'>{labels.whichSection}</label>
          <select id='practice-w2-section' value={section} onChange={event => {
            setSection(event.target.value as Section | '');
            setBoxOne({ amount: '', source: '' });
          }}>
            <option value=''>{labels.chooseSection}</option>
            {sections.map(area => <option key={area} value={area}>{labels.sections[area]}</option>)}
          </select>
        </div>}
        {section === 'wages' && <>
          <div className='account-intake-field'>
            <label htmlFor='practice-w2-box-one-source'>{labels.boxOneSource}</label>
            <select id='practice-w2-box-one-source' value={boxOne.source} onChange={event => {
              setBoxOne({ amount: '', source: event.target.value as BoxOneSource | '' });
            }}>
              <option value=''>{labels.boxOneAmount}</option>
              <option value='blank'>{labels.boxOneBlank}</option>
              <option value='unreadable'>{labels.boxOneUnreadable}</option>
            </select>
          </div>
          {!boxOne.source && <TextField id='practice-w2-box-one' inputMode='decimal'
            label={labels.boxOne} hint={labels.boxOneHint} value={boxOne.amount}
            onChange={event => setBoxOne({ amount: event.target.value, source: '' })} />}
        </>}
      </fieldset>
      {(status === 'retry' || status === 'blocked' || status === 'rejected') && <p className='account-status' role='alert'
        data-tone='error' data-practice-upload-status={status}>{status === 'retry' ? labels.interrupted : labels[status]}</p>}
      {status === 'sending' && <p className='account-status' role='status' data-practice-upload-status='sending'>{labels.sending}</p>}
      {status === 'received' && versionId && <div className='account-status' role='status' data-practice-complete={versionId}>
        <p>{labels.complete}</p>
        <p>{labels.reference} <code>{versionId.slice(0, 8)}</code></p>
      </div>}
      {status !== 'received' && <div className='account-action-row'>
        <Button type='submit' disabled={!canCheck || status === 'sending' || status === 'rejected'}>
          {status === 'retry' ? labels.retry : labels.continue}</Button>
      </div>}
    </>}
  </form>;
}

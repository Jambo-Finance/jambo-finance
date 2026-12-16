'use client';

import { useId, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import { TextField } from '@/components/controls/text-field';
import { clientIdentityLabels } from './labels';
import { fictionalFilingExample, type PracticeFilingDetails } from './practice-filing-details';

const fields = ['ssn', 'birthDate', 'street', 'city', 'state', 'zip'] as const;
type SampleFields = Omit<PracticeFilingDetails, 'idPdf'>;
type IdCheck = 'empty' | 'checking' | 'invalid' | { matched: string };

export function PracticeFilingForm({ locale, sample, idPdf, pending, onSave }: {
  locale: 'en' | 'sw';
  sample: 'primary' | 'spouse';
  idPdf: string;
  pending: boolean;
  onSave: (details: PracticeFilingDetails) => void;
}) {
  const labels = clientIdentityLabels[locale].filingDetails;
  const example = fictionalFilingExample(sample);
  const [values, setValues] = useState<Partial<SampleFields>>({});
  const [editing, setEditing] = useState<keyof SampleFields>();
  const [id, setId] = useState<IdCheck>('empty');
  const picker = useRef<HTMLInputElement>(null);
  const guidance = useId(), mismatch = useId(), fileStatus = useId();
  const idReady = typeof id === 'object' && id.matched === idPdf;
  const busy = pending || id === 'checking';
  const complete = fields.every(key => values[key] === example[key]);
  const differs = (key: keyof SampleFields) => {
    const value = values[key];
    return value !== undefined && value !== example[key]
      && (editing !== key || !example[key].startsWith(value));
  };
  const filename = `practice-${sample}-photo-id.pdf`;

  // Both choices use the same File read. Only the issued bytes can leave this form.
  async function checkId(chosen?: File) {
    if (busy) return;
    setId('checking');
    try {
      const expected = atob(idPdf);
      const file = chosen ?? new File([Uint8Array.from(expected, c => c.charCodeAt(0))], filename, { type: 'application/pdf' });
      if (!expected.length || file.size !== expected.length) {
        setId('invalid');
        return;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      setId(bytes.length === expected.length && bytes.every((byte, i) => byte === expected.charCodeAt(i))
        ? { matched: idPdf } : 'invalid');
    } catch {
      setId('invalid');
    }
  }

  return <form className='identity-filing-form' aria-label={labels.title} aria-describedby={guidance}
    autoComplete='off' aria-busy={busy} onSubmit={event => {
      event.preventDefault();
      if (!busy && complete && idReady) onSave({ ...example, idPdf });
    }}>
    <p>{labels.reason}</p>
    <p id={guidance} className='identity-note'>{labels.guidance}</p>
    <Button className='mt-3' variant='secondary' disabled={busy} onClick={() => setValues(example)}>{labels.fill}</Button>
    <div className='identity-filing-fields'>
      {fields.map(key => <TextField key={key} label={labels[key]} required disabled={busy} autoComplete='off'
        type={key === 'ssn' ? 'password' : key === 'birthDate' ? 'date' : 'text'}
        inputMode={key === 'ssn' || key === 'zip' ? 'numeric' : undefined}
        maxLength={key === 'birthDate' ? undefined : 128} spellCheck={false}
        onFocus={() => setEditing(key)} onBlur={() => setEditing(undefined)}
        aria-invalid={differs(key)} aria-describedby={differs(key) ? mismatch : undefined}
        value={values[key] ?? ''} onChange={event => setValues({ ...values, [key]: event.target.value })} />)}
    </div>
    {fields.some(differs) && <p role='alert' className='identity-error' id={mismatch}>{labels.mismatch}</p>}
    <fieldset className='mt-4 min-w-0'>
      <legend className='font-semibold'>{labels.photoId}</legend>
      <div className='flex flex-wrap gap-2 pt-2'>
        <Button variant='secondary' disabled={busy} onClick={() => void checkId()}>{labels.useId}</Button>
        <Button variant='secondary' disabled={busy} aria-describedby={fileStatus}
          onClick={() => picker.current?.click()}>{labels.choose}</Button>
        <input ref={picker} hidden type='file' accept='application/pdf,.pdf' aria-label={labels.choose} disabled={busy}
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void checkId(file);
          }} />
        <a className='inline-flex min-h-11 items-center text-primary underline underline-offset-4'
          href={`data:application/pdf;base64,${idPdf}`} download={filename}>{labels.download}</a>
      </div>
      <div id={fileStatus} role='status'>
        {id === 'checking' && <p>{labels.checking}</p>}
        {id === 'invalid' && <p className='identity-error'>{labels.invalid}</p>}
        {idReady && <p>{labels.ready}</p>}
      </div>
    </fieldset>
    <Button className='mt-4' type='submit' disabled={busy || !complete || !idReady}>
      {pending ? labels.saving : labels.save}
    </Button>
  </form>;
}

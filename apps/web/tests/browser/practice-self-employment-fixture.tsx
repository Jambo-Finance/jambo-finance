'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';

const answers = ['yes', 'no', 'unsure'] as const;
type Answer = (typeof answers)[number];
type ReviewStatus = 'unanswered' | 'w2-intake' | 'tax-practice-review';
type Snapshot = { answer: Answer | null; reviewStatus: ReviewStatus; revision: number };
type FixtureError = 'loadError' | 'saveError' | 'conflict';
type Props = { apiPath: string; caseId: string; locale: Locale };

const copy = {
  en: {
    heading: 'Self-employment practice',
    sampleOnly: 'Answer for the made-up case.',
    question: 'Did you earn money from self-employment in 2026?',
    answers: { yes: 'Yes', no: 'No', unsure: 'Not sure' },
    save: 'Save answer',
    saving: 'Saving answer…',
    saved: 'Answer saved.',
    loading: 'Opening the practice case…',
    loadError: 'We could not open the practice case.',
    saveError: 'We could not confirm your save. Reload the case to check your answer.',
    conflict: 'The saved answer changed. Reload the case before trying again.',
    reload: 'Reload practice case',
    review: {
      unanswered: 'No answer saved yet.',
      'w2-intake': 'Continue with the W-2 intake questions.',
      'tax-practice-review': 'Waiting for Tax Practice to confirm which records are needed.',
    },
  },
  sw: {
    heading: 'Zoezi kuhusu kujiajiri',
    sampleOnly: 'Jibu kwa kutumia taarifa za mfano.',
    question: 'Je, ulipata mapato kutokana na kujiajiri mwaka wa 2026?',
    answers: { yes: 'Ndiyo', no: 'Hapana', unsure: 'Sina uhakika' },
    save: 'Hifadhi jibu',
    saving: 'Jibu linahifadhiwa…',
    saved: 'Jibu limehifadhiwa.',
    loading: 'Zoezi linafunguka…',
    loadError: 'Hatukuweza kufungua zoezi.',
    saveError: 'Hatukuweza kuthibitisha kama jibu limehifadhiwa. Fungua zoezi upya ili kulikagua.',
    conflict: 'Jibu lililohifadhiwa limebadilika. Fungua zoezi upya kabla ya kujaribu tena.',
    reload: 'Fungua zoezi upya',
    review: {
      unanswered: 'Bado hakuna jibu lililohifadhiwa.',
      'w2-intake': 'Endelea kujibu maswali kuhusu fomu ya W-2.',
      'tax-practice-review': 'Tunasubiri timu ya Tax Practice ithibitishe ni nyaraka gani zinahitajika.',
    },
  },
} as const;

function SelfEmploymentForm({ apiPath, caseId, locale }: Props) {
  const labels = copy[locale];
  const container = useRef<HTMLElement>(null);
  const saveRequest = useRef<AbortController | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<FixtureError | null>(null);

  useEffect(() => {
    if (window.location.hash !== '#practice-self-employment') return;
    const frame = requestAnimationFrame(() => container.current?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const request = new AbortController();
    async function load() {
      try {
        const response = await fetch(`${apiPath}?${new URLSearchParams({ caseId })}`, { signal: request.signal, cache: 'no-store' });
        if (!response.ok) throw new Error('Practice case could not load');
        const current: Snapshot = await response.json();
        request.signal.throwIfAborted();
        setSnapshot(current);
        setAnswer(current.answer);
      } catch {
        if (!request.signal.aborted) setError('loadError');
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => { request.abort(); saveRequest.current?.abort(); };
  }, [apiPath, caseId, loadAttempt]);

  function reload() {
    setLoading(true);
    setError(null);
    setLoadAttempt(attempt => attempt + 1);
  }

  const canSave = Boolean(answer && snapshot && answer !== snapshot.answer && !loading && !saving && !error);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || !answer || !snapshot || saveRequest.current) return;
    const request = new AbortController();
    saveRequest.current = request;
    setSaving(true);
    try {
      const response = await fetch(apiPath, { method: 'POST', signal: request.signal, cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'save', caseId, answer, expectedRevision: snapshot.revision }) });
      if (response.status === 409) { setError('conflict'); return; }
      if (!response.ok) throw new Error('Practice answer save is unconfirmed');
      const current: Snapshot = await response.json();
      request.signal.throwIfAborted();
      setSnapshot(current);
      setAnswer(current.answer);
    } catch {
      if (!request.signal.aborted) setError('saveError');
    } finally {
      saveRequest.current = null;
      if (!request.signal.aborted) setSaving(false);
    }
  }

  return <section id='practice-self-employment' data-self-employment-case ref={container}
    className='account-sheet grid gap-4' aria-labelledby='practice-self-employment-title'>
    <h2 id='practice-self-employment-title'>{labels.heading}</h2>
    <p>{labels.sampleOnly}</p>
    {error && <div className='grid justify-items-start gap-2'>
      <p className='account-status' data-self-employment-error data-tone='error' role='alert'>{labels[error]}</p>
      <Button variant='secondary' data-self-employment-reload onClick={reload}>{labels.reload}</Button>
    </div>}
    {loading && <p role='status'>{labels.loading}</p>}
    {snapshot && <>
      <form className='account-intake-form' onSubmit={submit}>
        <fieldset className='grid gap-2' disabled={loading || saving || error !== null}>
          <legend>{labels.question}</legend>
          {answers.map(value => <label key={value} className='flex min-h-11 items-center gap-2'>
            <input type='radio' name='practice-self-employment-answer' data-self-employment-answer value={value}
              checked={answer === value} onChange={() => setAnswer(value)} />
            {labels.answers[value]}
          </label>)}
          <Button type='submit' data-self-employment-save disabled={!canSave} className='justify-self-start'>
            {saving ? labels.saving : labels.save}
          </Button>
        </fieldset>
      </form>
      <div className='account-status' role='status'>
        {snapshot.answer !== null && snapshot.answer === answer && <p data-self-employment-saved={snapshot.revision} data-revision={snapshot.revision}>
          {labels.saved}
        </p>}
        <p data-self-employment-review data-status={snapshot.reviewStatus}>{labels.review[snapshot.reviewStatus]}</p>
      </div>
    </>}
  </section>;
}

export function PracticeSelfEmploymentFixture(props: Props) {
  return <SelfEmploymentForm key={`${props.apiPath}:${props.caseId}`} {...props} />;
}

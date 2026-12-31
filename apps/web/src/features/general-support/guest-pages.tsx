'use client';

import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import Image from 'next/image';
import { ArrowRight, CircleHelp, Inbox, KeyRound, LockKeyhole, LogIn, Mail, MessageSquareText, Send, Smartphone } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { TextField } from '@/components/controls/text-field';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import { MessageField } from './message-field';
import { SupportTopics, TicketNextAction, type SupportTopic as Topic } from './ticket-next-action';
import { supportCategoryRequiresDetails } from '../../lib/general-support-topics';
import { GuestRecoveryPanel, isPracticeRecoveryEligible, SupportRecoverySignInHelp } from './recovery-panel';
import { PublicHeader } from '@/components/public/header';
import { PublicFooter } from '@/components/public/footer';
import type { getPublicLabels } from '@/components/public/labels';
import type { Locale } from '@/localization/routing';
import { Link, useRouter } from '@/localization/navigation';
import { createGuestSupportClient } from './guest-http-client';
import { createGuestSupportController, signInIssues, type GuestOutcome, type GuestSnapshot, type GuestSupportController } from './guest-controller';
import type { GuestMessage } from './guest-contracts';
import { guestSupportLabels, type GuestSupportLabels } from './guest-labels';
import { generalSupportLabels } from './labels';
import './support.css';
import './guest-support.css';

type FocusTarget = 'email' | 'code' | 'subject' | 'composer' | 'heading';
type Perform = (target: FocusTarget, action: () => Promise<GuestOutcome | null>) => Promise<GuestOutcome | null>;
const requestOptions = { signIn: 'signInHelp', new: 'generalQuestion' } as const;
const issueIcons = {
  lostAuthenticator: Smartphone, lostEmail: Mail, forgotPassword: KeyRound,
  missingCode: Inbox, passkeyTrouble: LogIn, otherAccount: CircleHelp,
};
type Preset = Extract<Topic, 'fees' | 'website'>;

function GuestSupportSkeleton({ exactReference, thread, labels }: { exactReference: boolean; thread: boolean; labels: GuestSupportLabels }) {
  if (thread) return <div className='guided-ticket' data-guest-support-skeleton='thread' aria-hidden='true'>
    <div className='guided-panel guided-status'>
      <div className='support-ticket-heading'>
        <div className='guided-row'><Skeleton className='h-5 w-32' /><Skeleton className='h-5 w-16' /></div>
        <Skeleton className='h-5 w-4/5' />
        <Skeleton className='h-10 w-3/5' />
      </div>
      <Skeleton className='h-7 w-1/2' />
      <Skeleton className='h-5 w-4/5' />
      <Skeleton className='h-12 w-36 rounded-lg' />
    </div>
    <div className='guided-panel guided-conversation'>
      <Skeleton className='h-6 w-36' />
      <Skeleton className='h-5 w-3/4' />
      <Skeleton className='h-5 w-2/3' />
      <div className='guest-support-step guest-support-reply'>
        <Skeleton className='h-5 w-20' />
        <Skeleton className='h-22' />
        <Skeleton className='h-12 w-32 rounded-lg' />
      </div>
    </div>
  </div>;
  if (exactReference) return <div className='guest-support-step guided-panel' data-guest-support-skeleton='contact' aria-hidden='true'>
    <h2 className='invisible'>{labels.returnRequest}</h2>
    <GuestContactFieldSkeleton hint={labels.referenceHint} />
    <GuestContactFieldSkeleton hint={labels.emailHint} />
    <Skeleton className='h-11 w-36 rounded-lg' />
  </div>;
  return <div className='guided-panel guided-picker' data-guest-support-skeleton='contact' aria-hidden='true'>
    <fieldset>
      <legend><Skeleton className='h-[1.3em] w-36' /></legend>
      <SupportTopics value='' onChange={() => {}} labels={labels} disabled />
    </fieldset>
    <Skeleton className='h-12 rounded-lg' />
    <p className='guided-privacy'><LockKeyhole size={16} />{labels.privacyHint}</p>
  </div>;
}

function GuestContactFieldSkeleton({ hint }: { hint: string }) {
  return <div className='form-field'>
    <span className='form-field-label'><Skeleton className='h-lh w-28' /></span>
    <Skeleton className='h-[calc(3.25rem+2px)] rounded-lg' />
    <p className='form-field-hint relative'><span className='invisible'>{hint}</span>
      <Skeleton className='absolute inset-y-0 w-3/4' />
    </p>
  </div>;
}

export function GuestSupportPage({ locale, ticketId, publicLabels }: {
  locale: Locale; ticketId?: string; publicLabels: ReturnType<typeof getPublicLabels>;
}) {
  const labels = guestSupportLabels[locale];
  return <div className='public-page guest-support-page'>
    <a className='guest-support-skip' href='#guest-support-title'>{labels.skip}</a>
    <PublicHeader currentLocale={locale} labels={publicLabels.header} appearance='surface' howItWorksHref={`/${locale}#welcome-begin`} />
    <main className='guest-support-main' aria-labelledby='guest-support-title'>
      <div className='guest-support-backdrop' aria-hidden='true'>
        <Image src='/images/help/guide-write-request-wide.webp' fill unoptimized loading='eager' alt='' />
      </div>
      <GuestSupportFlow key={`${locale}:${ticketId ?? 'new-request'}`} locale={locale} ticketId={ticketId} />
    </main>
    <PublicFooter labels={publicLabels.footer} currentLocale={locale} homeLabel={publicLabels.header.home}
      navigation={publicLabels.navigation} homeHref={`/${locale}`} />
  </div>;
}

function GuestSupportFlow({ locale, ticketId }: { locale: Locale; ticketId?: string }) {
  const labels = guestSupportLabels[locale], router = useRouter();
  const bodySlot = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null), retryButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const intent = useRef<{ target: FocusTarget; outcome: GuestOutcome } | null>(null);
  const [focusRevision, setFocusRevision] = useState(0);
  const [contactStep, setContactStep] = useState<{ generation: number; topic: Topic } | null>(null);
  const preset = useRef<{ challengeId: string; topic: Preset } | null>(null);
  const stepFocus = useRef<string | null>(null);
  const [hasRenderedThread, setHasRenderedThread] = useState(false);
  const [controller] = useState(() => createGuestSupportController(createGuestSupportClient('/api/general-support/guest', locale), { locale, ticketId, issueSubjects: guestSupportLabels }));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const pending = state.phase === 'checking' || state.phase === 'concealed' && state.notice === null;
  if (state.phase === 'ticket' && !hasRenderedThread) setHasRenderedThread(true);
  useLayoutEffect(() => {
    const body = content.current, slot = bodySlot.current;
    if (!body || !slot) return;
    const measure = () => {
      if (!body.hidden) slot.style.setProperty('--guest-support-content-height', `${body.getBoundingClientRect().height}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    let previousGeneration = controller.getSnapshot().generation;
    const stop = controller.subscribe(() => {
      const current = controller.getSnapshot();
      if (current.generation !== previousGeneration || ['checking', 'closing', 'concealed', 'unavailable'].includes(current.phase)) {
        measure();
        body.hidden = true;
        intent.current = null;
      }
      previousGeneration = current.generation;
    });
    const stopContext = controller.subscribeContext(() => channel.current?.postMessage({ type: 'changed' }));
    return () => { observer.disconnect(); stop(); stopContext(); };
  }, [controller]);
  useEffect(() => {
    let mounted = true, needsRefresh = true, scheduled = false;
    const resume = () => {
      if (document.hidden || !needsRefresh || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!mounted || document.hidden || !needsRefresh) return;
        needsRefresh = false;
        void controller.refresh();
      });
    };
    const pause = () => {
      needsRefresh = true;
      if (controller.getSnapshot().phase !== 'concealed') controller.conceal();
    };
    const visibility = () => { if (document.hidden) pause(); else resume(); };
    const blur = () => { if (!channel.current) pause(); };
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel.current = new BroadcastChannel('jambo-finance.general-support-guest-context');
        channel.current.onmessage = event => {
          if (mounted && event.data && typeof event.data === 'object' && event.data.type === 'changed') {
            needsRefresh = document.hidden;
            controller.conceal('bindingChanged');
          }
        };
      } catch { channel.current = null; }
    }
    document.addEventListener('visibilitychange', visibility); window.addEventListener('focus', resume); window.addEventListener('blur', blur);
    resume();
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', visibility); window.removeEventListener('focus', resume); window.removeEventListener('blur', blur);
      channel.current?.close(); channel.current = null; controller.conceal();
    };
  }, [controller]);
  useEffect(() => {
    const delay = controller.nextDelay(); if (delay === null) return;
    const timer = window.setTimeout(() => controller.tick(), Math.ceil(delay));
    return () => window.clearTimeout(timer);
  }, [controller, state.clockRevision, state.binding, state.challenge, state.resendReady, state.codeExpired]);
  const topic = contactStep?.generation === state.generation ? contactStep.topic : null;
  const visiblePhase = !['checking', 'closing', 'concealed', 'unavailable'].includes(state.phase);
  useLayoutEffect(() => {
    if (content.current) content.current.hidden = !visiblePhase || document.hidden || controller.getSnapshot() !== state;
  }, [controller, state, visiblePhase]);
  useLayoutEffect(() => {
    if (stepFocus.current && state.phase === 'required' && !document.hidden && !content.current?.hidden) {
      content.current?.querySelector<HTMLElement>(stepFocus.current)?.focus();
      stepFocus.current = null;
    }
    const next = intent.current; if (!next) return;
    intent.current = null;
    if (document.hidden || !controller.isCurrent(next.outcome) || !content.current || content.current.hidden) return;
    content.current.querySelector<HTMLElement>(`[data-guest-focus='${next.target}']`)?.focus();
  }, [controller, focusRevision, state]);
  useLayoutEffect(() => {
    if (state.uncertain && !state.busy && !document.hidden) retryButton.current?.focus();
  }, [state.uncertain, state.busy]);
  const perform: Perform = async (target, action) => {
    const result = await action();
    if (!result || document.hidden || !controller.isCurrent(result)) return null;
    // Keep only the public preset key while the customer checks email. A new
    // challenge, another ticket or an edited draft never inherits this text.
    const current = controller.getSnapshot();
    if (result.operation === 'challenge' && current.challenge) {
      const selected = topic ?? (preset.current?.challengeId === state.challenge?.id ? preset.current?.topic : null);
      preset.current = selected === 'fees' || selected === 'website' ? { challengeId: current.challenge.id, topic: selected } : null;
    } else if (result.operation === 'verify') {
      const saved = preset.current;
      preset.current = null;
      if (saved && saved.challengeId === state.challenge?.id && current.phase === 'compose'
        && current.mode === 'new' && !current.bodyEdited && !current.subject && !current.body) {
        controller.edit({ subject: labels[saved.topic], body: labels[saved.topic === 'fees' ? 'feesMessage' : 'websiteMessage'] });
      }
    } else if (result.operation === 'close') {
      preset.current = null;
      setContactStep(null);
    }
    intent.current = { target, outcome: result }; setFocusRevision(value => value + 1); return result;
  };
  async function created(action: () => Promise<GuestOutcome | null>) {
    const result = await action();
    if (result?.operation !== 'create' || !result.ticketId || !heading.current || document.hidden || !controller.isCurrent(result)) return;
    heading.current.focus();
    if (!document.hidden && controller.isCurrent(result)) router.replace(`/support/${result.ticketId}`);
  }
  async function changeContact(useAccountEmail = false) {
    const result = await perform('email', () => controller.close());
    if (!result || !controller.isCurrent(result)) return;
    if (ticketId) router.replace('/support');
    else if (useAccountEmail) controller.edit({ mode: 'signIn', issue: 'lostAuthenticator' });
  }
  const disabled = state.busy || state.loadingMore || state.uncertain || state.refreshRequired;
  const codeNotice = state.phase === 'challenge' && (state.notice === 'codeInvalid' || state.notice === 'invalid'
    || state.notice === 'codeExpired' || state.notice === 'attemptsExhausted');
  const saved = state.notice === 'savedRequest' || state.notice === 'savedReply' || state.notice === 'savedReopen' || state.notice === 'closed' || state.notice === 'codeNotice';
  const thread = state.phase === 'ticket' || pending && (hasRenderedThread || state.ticketCreated);
  const pick = !ticketId && !thread && (pending || (state.phase === 'required' && !topic && state.mode === 'new'));
  const signIn = state.phase === 'required' && state.mode === 'signIn';
  function choose(next: Topic | 'existing' | null) {
    setContactStep(next && next !== 'existing' ? { generation: state.generation, topic: next } : null);
    stepFocus.current = !next ? 'input[name="requestMode"]' : next === 'signIn' ? 'input[name="signInIssue"]'
      : next === 'existing' ? 'input[name="ticketReference"]' : 'input[name="email"]';
    controller.edit({ mode: next === 'existing' || next === 'signIn' ? next : 'new', issue: null, reference: '', email: '' });
  }
  return <section className='general-support guest-support-flow guided-shell' data-guided-picker={pick || undefined}
    data-guided-thread={thread || undefined} data-guest-support-phase={state.phase}
    aria-busy={state.busy || state.loadingMore}>
    <header className={thread ? 'sr-only' : 'guest-support-heading guided-intro'}>
      {!thread && <span className='guided-eyebrow'><MessageSquareText size={16} aria-hidden />{labels.guest}</span>}
      <h1 ref={heading} id='guest-support-title' tabIndex={-1}>{pick ? labels.welcome : signIn ? labels.signInHelp : labels.title}</h1>
      {!thread && <p>{pick ? labels.welcomeHint : signIn ? labels.signInIntro : labels.intro}</p>}
      {pick && <Button type='button' className='guided-existing' data-guest-existing='' disabled={pending || disabled}
        onClick={() => choose('existing')}>{labels.returnRequest}<ArrowRight aria-hidden /></Button>}
      {!ticketId && !pick && state.phase === 'required' && <Button type='button' className='guided-existing'
        disabled={disabled} onClick={() => choose(null)}>{labels.changeIssue}</Button>}
    </header>
    <div className='guest-support-workspace guided-workspace'>
    <span className='sr-only' role='status'>{pending ? generalSupportLabels[locale].loading : ''}</span>
    {state.busy ? <p className='support-notice' role='status'>{labels.working}</p>
      : state.loadingMore && <p className='support-notice' role='status'>{generalSupportLabels[locale].loading}</p>}
    {state.notice && state.notice !== 'codeNotice' && state.notice !== 'codeNotQueued' && !codeNotice &&
      <p className='support-notice' role={saved ? 'status' : 'alert'}>{labels[state.notice]}</p>}
    {state.uncertain && <div role='alert' className='support-notice'><p>{state.pendingOperation === 'close' ? labels.closeUncertain : labels.uncertain}</p>
      <div className='support-actions'><Button ref={retryButton} disabled={state.busy} onClick={() => {
        if (state.pendingOperation === 'create') void created(() => controller.retry());
        else void perform(state.pendingOperation === 'verify' ? 'heading' : state.pendingOperation === 'challenge' ? 'code'
          : state.pendingOperation === 'close' ? 'email' : 'composer', () => controller.retry());
      }}>{labels.retry}</Button>
        <Button variant='secondary' disabled={state.busy} onClick={() => void perform('heading', () => controller.refresh())}>{labels.checkCurrent}</Button></div>
    </div>}
    <div ref={bodySlot} className='guest-support-content' data-pending={pending || undefined} aria-busy={pending}
      hidden={!visiblePhase && !pending}>
      {pending && <GuestSupportSkeleton exactReference={Boolean(ticketId)} thread={hasRenderedThread || state.ticketCreated} labels={labels} />}
      <div ref={content} className={thread ? 'flow-root' : 'flow-root guided-panel'} hidden={!visiblePhase}>
        {pick && state.phase === 'required' && <TopicPicker labels={labels} disabled={disabled} onContinue={choose} />}
        {!pick && state.phase === 'required' && <ContactForm state={state} controller={controller} labels={labels} fixedReference={ticketId}
          disabled={disabled} perform={perform} />}
        {state.phase === 'challenge' && <CodeForm state={state} controller={controller} labels={labels} locale={locale}
          disabled={disabled} perform={perform} onChangeContact={() => void changeContact()} />}
        {state.phase === 'mismatch' && <div className='guest-support-step'><p>{labels.mismatch}</p>
          <Button disabled={disabled} onClick={() => void perform('email', () => controller.close())}>{labels.close}</Button></div>}
        {(state.phase === 'compose' || state.phase === 'ticket') && state.binding && <>
          {state.phase === 'compose' && !state.ticketCreated && <section className='support-compose'>
            <h2 data-guest-focus='heading' tabIndex={-1}>{labels.newRequest}</h2>
            <RequestForm state={state} controller={controller} labels={labels} disabled={disabled}
              onUseAccountEmail={() => void changeContact(true)} onSubmit={() => void created(() => controller.create())} />
          </section>}
          {state.phase === 'ticket' && state.view && <GuestThread state={state} controller={controller} labels={labels} locale={locale}
            disabled={disabled} perform={perform} />}
          {state.phase === 'compose' && <GuestAccess state={state} controller={controller} labels={labels} locale={locale} perform={perform} />}
        </>}
      </div>
    </div>
    {(!pending && ['concealed', 'unavailable', 'closing'].includes(state.phase) || state.refreshRequired
      || (state.phase === 'required' && (state.notice === 'bindingChanged' || state.notice === 'accessRequired'))) && !state.uncertain && !state.busy &&
      <Button variant='secondary' onClick={() => void perform('heading', () => controller.refresh())}>{labels.checkCurrent}</Button>}
    </div>
    <div className='guest-support-links'>
      <Link href='/account/support' className='support-back'>{labels.accountLink}</Link>
      <Link href='/' className='support-back'>{labels.home}</Link>
    </div>
  </section>;
}

function TopicPicker({ labels, disabled, onContinue }: {
  labels: GuestSupportLabels; disabled: boolean; onContinue(topic: Topic): void;
}) {
  const [value, setValue] = useState<Topic | ''>('');
  return <form className='guided-picker' name='general-support-guest-contact'
    onSubmit={event => { event.preventDefault(); if (value && !disabled) onContinue(value); }}>
    <fieldset>
      <legend>{labels.chooseTopic}</legend>
      <SupportTopics value={value} onChange={setValue} labels={labels} disabled={disabled} />
    </fieldset>
    <Button className='guided-continue' type='submit' disabled={!value || disabled}>{labels.continue}<ArrowRight aria-hidden /></Button>
    <p className='guided-privacy'><LockKeyhole size={16} aria-hidden />{labels.privacyHint}</p>
  </form>;
}

function GuestAccess({ state, controller, labels, locale, perform }: Omit<ChoiceProps, 'disabled'> & { locale: Locale; perform: Perform }) {
  if (!state.binding) return null;
  return <details className='guest-support-access' open={state.phase === 'compose'}>
    <summary>{labels.requestAccess}</summary>
    {state.view && <dl className='support-facts'><div><dt>{labels.created}</dt><dd><Timestamp value={state.view.ticket.createdAt} locale={locale} /></dd></div>
      <div><dt>{labels.updated}</dt><dd><Timestamp value={state.view.ticket.updatedAt} locale={locale} /></dd></div></dl>}
    <p>{labels.accessExpires}: <Timestamp value={state.binding.expiresAt} locale={locale} /></p>
    <p className='support-secondary'>{labels.accessHint}</p>
    <p className='support-secondary'>{labels.scope}</p>
    <div className='support-actions'><Button variant='secondary' disabled={state.busy} onClick={() => void perform('heading', () => controller.refresh())}>{labels.refresh}</Button>
      <Button variant='secondary' disabled={state.busy} onClick={() => void perform('email', () => controller.close())}>{labels.close}</Button></div>
  </details>;
}

type ChoiceProps = { state: GuestSnapshot; controller: GuestSupportController; labels: GuestSupportLabels; disabled: boolean };
function RequestChoices({ state, controller, labels, disabled }: ChoiceProps) {
  const choiceId = useId();
  const contact = state.phase === 'required';
  return <>
    {!contact && <fieldset className='guest-support-choice'>
      <legend>{labels.chooseRequest}</legend>
      {(['signIn', 'new'] as const).map(mode =>
        <label key={mode} htmlFor={`${choiceId}-${mode}`}>
          <input id={`${choiceId}-${mode}`} type='radio' name='requestMode' value={mode} checked={state.mode === mode}
            disabled={disabled} onChange={() => controller.edit({ mode })} />
          <span>{labels[requestOptions[mode]]}</span>
        </label>)}
    </fieldset>}
    {state.mode === 'signIn' && <fieldset className='guest-support-choice guest-support-issues'>
      <legend>{labels.chooseIssue}</legend>
      <div className='guided-choices'>
        {signInIssues.map(issue => {
          const Icon = issueIcons[issue];
          return <label key={issue} className='guided-choice' htmlFor={`${choiceId}-${issue}`}>
            <span className='guided-icon'><Icon size={21} aria-hidden /></span>
            <span>{labels[issue]}<span className='guided-hint'>{labels.topicDescriptions[issue]}</span></span>
            <input id={`${choiceId}-${issue}`} type='radio' name='signInIssue' value={issue} checked={state.issue === issue}
              required={contact} disabled={disabled} onChange={() => controller.edit({ issue })} />
          </label>;
        })}
      </div>
    </fieldset>}
  </>;
}

function IssueHelp({ state, controller, labels, disabled }: ChoiceProps) {
  if (state.mode !== 'signIn' || !state.issue) return null;
  if (state.issue === 'forgotPassword') return <div className='guest-support-step'>
    <p>{labels.passwordHint}</p>
    <Button asChild className='justify-self-start'><Link href='/forgot-password'>{labels.resetPassword}</Link></Button>
    <Button type='button' variant='secondary' disabled={disabled} onClick={event => {
      const option = event.currentTarget.form?.querySelector<HTMLInputElement>('input[name="signInIssue"][value="lostAuthenticator"]');
      const choices = option?.closest('details');
      if (choices) choices.open = true;
      controller.edit({ issue: 'lostAuthenticator' });
      option?.focus();
    }}>{labels.alsoLostAuthenticator}</Button>
  </div>;
  if (state.issue === 'otherAccount') return null;
  if (state.issue === 'lostAuthenticator') {
    if (state.phase === 'compose' && !state.requestedAuthenticatorHelp) return null;
    return <SupportRecoverySignInHelp labels={labels.selfService} stage={state.phase === 'compose' ? 'message' : 'contact'} />;
  }
  return <div className='guest-support-help'>
    {state.issue === 'lostEmail' && <><p>{labels.lostEmailHint}</p><p>{labels.privacyHint}</p></>}
    <Link href='/sign-in' className='support-back'>{labels.trySignIn}</Link>
  </div>;
}

function RequestForm({ onSubmit, onUseAccountEmail, ...choices }: ChoiceProps & { onSubmit(): void; onUseAccountEmail(): void }) {
  const { state, controller, labels, disabled } = choices;
  const issue = state.mode === 'signIn' ? state.issue : null;
  const manual = state.mode !== 'signIn' || issue === 'otherAccount';
  const needsAccountEmail = issue === 'lostAuthenticator' && !state.requestedAuthenticatorHelp;
  const topics = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (state.notice !== 'chooseRecoveryTopic' || !topics.current || document.hidden) return;
    topics.current.open = true;
    topics.current.querySelector<HTMLInputElement>('[name="signInIssue"]')?.focus();
  }, [state.notice]);
  return <form name='general-support-guest-create' onSubmit={event => { event.preventDefault(); onSubmit(); }}>
    <details ref={topics} className='guest-support-edit'>
      <summary>{!manual && !issue ? labels.chooseIssuePrompt : labels.changeIssue}</summary>
      <RequestChoices {...choices} />
    </details>
    {issue && issue !== 'otherAccount' && <div className='grid gap-2'><span className='form-field-label'>{labels.subject}</span>
      <p data-guest-issue={issue}>{labels[issue]}</p></div>}
    {(issue === 'forgotPassword' || issue === 'lostEmail' || issue === 'lostAuthenticator') && <IssueHelp {...choices} />}
    {manual && <TextField name='subject' label={labels.subject} required maxLength={512} autoComplete='off' data-guest-focus='subject'
      disabled={disabled} value={state.subject} onChange={event => controller.edit({ subject: event.target.value })} />}
    {needsAccountEmail && <div className='guest-support-step'>
      <p role='status'>{labels.verifyAccountContact}</p>
      <Button type='button' disabled={disabled} onClick={onUseAccountEmail}>{labels.useAccountEmail}</Button>
    </div>}
    {issue !== 'forgotPassword' && !needsAccountEmail && <>
      <MessageField data-guest-focus='composer' label={supportCategoryRequiresDetails(issue) || issue === 'lostAuthenticator' ? labels.message : labels.detailsOptional}
        required={supportCategoryRequiresDetails(issue) || issue === 'lostAuthenticator'} value={state.body} disabled={disabled} onChange={body => controller.edit({ body })} />
      {issue && issue !== 'lostAuthenticator' && !supportCategoryRequiresDetails(issue) && <p>{labels.presetHint}</p>}
      {issue !== 'lostEmail' && <p className='support-secondary'>{issue ? labels.privacyHint : labels.privacy}</p>}
      <Button type='submit' disabled={disabled || (!manual && !issue)}>{labels.sendRequest}</Button>
    </>}
  </form>;
}

function ContactForm({ state, controller, labels, fixedReference, disabled, perform }: {
  state: GuestSnapshot; controller: GuestSupportController; labels: GuestSupportLabels; fixedReference?: string; disabled: boolean; perform: Perform;
}) {
  const signIn = !fixedReference && state.mode === 'signIn';
  return <form name='general-support-guest-contact' className='guest-support-step' onSubmit={event => { event.preventDefault(); void perform('code', () => controller.sendCode()); }}>
    {!signIn && <h2>{state.mode === 'existing' ? labels.returnRequest : labels.newRequest}</h2>}
    {signIn && <RequestChoices state={state} controller={controller} labels={labels} disabled={disabled} />}
    {(fixedReference || state.mode === 'existing') && <TextField name='ticketReference' label={labels.reference} hint={labels.referenceHint}
      autoComplete='off' autoCapitalize='none' spellCheck={false} required maxLength={36} readOnly={!!fixedReference}
      pattern='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}'
      value={state.reference} disabled={disabled} onChange={event => controller.edit({ reference: event.target.value })} />}
    {signIn && <IssueHelp state={state} controller={controller} labels={labels} disabled={disabled} />}
    {(!signIn || (state.issue && state.issue !== 'forgotPassword')) && <>
      <p className='support-secondary'>{labels.scope}</p>
      <TextField name='email' label={labels.email} hint={state.mode === 'existing' ? labels.emailHint
        : signIn && state.issue !== 'lostEmail' ? labels.accountEmailHint : labels.newEmailHint}
        type='email' autoComplete='email' autoCapitalize='none' spellCheck={false} required maxLength={254} data-guest-focus='email'
        disabled={disabled} value={state.email} onChange={event => controller.edit({ email: event.target.value })} />
      {state.notice === 'codeNotQueued' && <p role='alert' className='support-notice'>{labels.codeNotQueued}</p>}
      <Button type='submit' disabled={disabled}>{labels.sendCode}</Button>
    </>}
  </form>;
}
function CodeForm({ state, controller, labels, locale, disabled, perform, onChangeContact }: {
  state: GuestSnapshot; controller: GuestSupportController; labels: GuestSupportLabels; locale: Locale; disabled: boolean;
  perform: Perform; onChangeContact(): void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const invalidCode = state.notice === 'codeInvalid' ? labels.codeInvalid : state.notice === 'invalid' ? labels.enterCode : undefined;
  useLayoutEffect(() => {
    if (invalidCode && !disabled && !state.codeExpired && !document.hidden) field.current?.focus();
  }, [invalidCode, disabled, state.codeExpired]);
  return <section className='guest-support-step guest-support-code'><h2 data-guest-focus='heading' tabIndex={-1}>{labels.codeTitle}</h2>
    {state.codeExpired ? <p role='status'>{state.notice === 'attemptsExhausted' ? labels.attemptsExhausted : labels.codeExpired}</p>
      : !invalidCode && state.notice !== 'codeNotQueued' &&
        <p role={state.notice === 'codeNotice' ? 'status' : undefined}>{labels.codeNotice}</p>}
    <form name='general-support-guest-code' noValidate onSubmit={event => { event.preventDefault(); void perform('heading', () => controller.verify()); }}>
      <TextField ref={field} name='code' label={labels.code} hint={state.codeExpired ? undefined : labels.codeHint} error={invalidCode}
        autoComplete='one-time-code' inputMode='numeric'
        pattern='[0-9]{6}' required maxLength={6} data-guest-focus='code' value={state.code} disabled={disabled || state.codeExpired}
        onChange={event => controller.edit({ code: event.target.value })} />
      <Button type='submit' disabled={disabled || state.codeExpired}>{labels.verify}</Button>
    </form>
    {state.challenge && !state.codeExpired && <p className='support-secondary'>{labels.codeExpires}: <Timestamp value={state.challenge.expiresAt} locale={locale} /></p>}
    {state.notice === 'codeNotQueued' && <p role='alert' className='support-notice'>{labels.codeNotQueued}</p>}
    <div className='support-actions'><Button variant='secondary' disabled={disabled || !state.resendReady || !state.email}
      onClick={() => void perform('code', () => controller.sendCode())}>{labels.resend}</Button>
      <Button variant='secondary' disabled={state.busy} onClick={onChangeContact}>{labels.changeContact}</Button></div>
    {!state.resendReady && state.challenge && state.email && <p className='support-secondary'>{labels.resendAt}: <Timestamp value={state.challenge.resendAt} locale={locale} /></p>}
    <p className='support-secondary'>{state.codeExpired && !state.email ? labels.getFreshCode : labels.restartHint}</p>
  </section>;
}
function Author({ message, labels }: { message: GuestMessage; labels: GuestSupportLabels }) {
  const role = message.author.role;
  const name = role === 'guest' ? labels.you : message.author.fullName ?? labels.nameUnavailable;
  const initials = name.trim().split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]).join('').toUpperCase();
  return <>
    <span className='guided-avatar' data-team={role === 'staff' || role === 'admin' || undefined} aria-hidden>{initials}</span>
    <strong>{name}</strong>
    <span className='guided-role'>{role === 'admin' ? labels.admin : role === 'staff' ? labels.staff : labels.customer}</span>
  </>;
}
function GuestThread({ state, controller, labels, locale, disabled, perform }: {
  state: GuestSnapshot; controller: GuestSupportController; labels: GuestSupportLabels; locale: Locale; disabled: boolean; perform: Perform;
}) {
  const view = state.view!;
  const replyId = useId();
  const support = generalSupportLabels[locale];
  const nextLabels = support.nextAction;
  const category = view.ticket.issue ?? view.ticket.category;
  const assignee = view.ticket.assignee ? view.ticket.assignee.fullName ?? labels.nameUnavailable : nextLabels.team;
  const resolved = view.ticket.status === 'resolved';
  const recoveryPanelAvailable = Boolean(state.binding) && isPracticeRecoveryEligible(view.ticket);
  const complete = view.nextAfter === null && view.messages.every((message, index) => message.number === String(index + 1));
  // A reply describes an observed message only. Never infer an issue, approval
  // or an identity check from a customer's subject, text or assignment.
  const lastRole = !resolved && complete && !state.uncertain && !state.refreshRequired
    && (!category || category === 'generalQuestion') ? view.messages.at(-1)?.author.role : undefined;
  const replied = lastRole === 'staff' || lastRole === 'admin';
  const title = replied ? nextLabels.replied : lastRole === 'guest' ? nextLabels.waitingTitle : nextLabels.title;
  const detail = resolved ? nextLabels.resolved : category === 'lostEmail' ? nextLabels.reviewOnly
    : category === 'lostAuthenticator' && !recoveryPanelAvailable ? nextLabels.recoveryReviewOnly
      : replied ? nextLabels.repliedHint : nextLabels.waiting;
  return <article className='support-detail guided-ticket'>
    <section className='guided-panel guided-status'>
    <header className='support-ticket-heading'>
      <div className='guided-row'>
        <span className='guided-eyebrow'><Inbox size={17} aria-hidden />{labels.reference}</span>
        <span className='support-status' data-status={view.ticket.status}>{labels[view.ticket.status]}</span>
      </div>
      <p className='guest-support-reference'><code>{view.ticket.id}</code></p>
      <h2 data-guest-focus='heading' tabIndex={-1}>{view.ticket.subject}</h2>
      {view.ticket.assignee && <p className='guest-support-assignee'>{support.assignedTo} · {assignee}</p>}
    </header>
    {state.binding && <GuestRecoveryPanel locale={locale} binding={state.binding} ticket={view.ticket} disabled={disabled}
      onRefresh={() => void perform('heading', () => controller.refresh())} />}
    <TicketNextAction labels={nextLabels} title={title} subject={view.ticket.subject}
      topic={category && category !== 'generalQuestion' ? labels[category] : nextLabels.unclassified}
      responsible={resolved || replied ? nextLabels.you : assignee}
      detail={detail}>
      {resolved
        ? <Button disabled={disabled} onClick={() => void perform('heading', () => controller.reopen())}>{labels.reopen}</Button>
        : <a className='support-back' href={`#${replyId}`}>{nextLabels.openReply}<MessageSquareText size={18} aria-hidden /></a>}
    </TicketNextAction>
    {!resolved && view.ticket.issue === 'lostAuthenticator' && !recoveryPanelAvailable &&
      <Link href='/get-help-signing-in' target='_blank' rel='noopener noreferrer' prefetch={false}
        className='support-back inline-block'>{labels.selfService.findMethod}</Link>}
    <GuestAccess state={state} controller={controller} labels={labels} locale={locale} perform={perform} />
    </section>
    <section className='guided-panel guided-conversation'>
    <header className='guided-row'><h2>{labels.conversation}</h2>
      {complete && <span className='guided-eyebrow'><MessageSquareText aria-hidden size={16} />{view.messages.length}</span>}
    </header>
    <ol className='support-messages'>{view.messages.map((message, index) => {
      const previous = index ? BigInt(view.messages[index - 1].number) : BigInt(0);
      const gap = BigInt(message.number) > previous + BigInt(1);
      return <Fragment key={message.id}>{gap && <li className='support-message-gap'><p>{labels.historyGap}</p>
        {view.nextAfter && <Button variant='secondary' disabled={disabled} onClick={() => void controller.moreMessages()}>{labels.moreMessages}</Button>}</li>}
        <li className='support-message' data-own={message.author.role === 'guest'}><header><Author message={message} labels={labels} /><Timestamp value={message.createdAt} locale={locale} /></header>
          <p className='support-message-body'>{message.body}</p></li></Fragment>;
    })}</ol>
    {!view.messages.length && <p>{labels.noMessages}</p>}
    {view.nextAfter && <Button variant='secondary' disabled={disabled} onClick={() => void controller.moreMessages()}>{labels.moreMessages}</Button>}
    {resolved && <p className='support-secondary'>{labels.resolvedHint}</p>}
    <form name='general-support-guest-reply' className='guest-support-step guest-support-reply' onSubmit={event => { event.preventDefault();
        if (!state.body.trim()) {
          document.getElementById(replyId)?.focus();
          return;
        }
        void perform('composer', () => controller.reply()); }}>
      <MessageField id={replyId} data-guest-focus='composer' label={labels.reply} placeholder={support.replyPlaceholder} rows={2} value={state.body} disabled={disabled} onChange={body => controller.edit({ body })} />
      <p className='support-secondary'>{labels.privacy}</p>
      <div className='guided-row'>
        <p className='support-secondary guided-privacy'><LockKeyhole size={16} aria-hidden />{labels.replyHere}</p>
        <Button type='submit' disabled={disabled} aria-disabled={!state.body.trim() || undefined}>{labels.sendReply}<Send aria-hidden size={18} /></Button>
      </div>
    </form>
    </section>
  </article>;
}

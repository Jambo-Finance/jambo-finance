'use client';

import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import Image from 'next/image';
import { Button } from '@/components/controls/button';
import { TextField } from '@/components/controls/text-field';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import { MessageField } from './message-field';
import { PublicHeader } from '@/components/public/header';
import { PublicFooter } from '@/components/public/footer';
import type { getPublicLabels } from '@/components/public/labels';
import type { Locale } from '@/localization/routing';
import { Link, useRouter } from '@/localization/navigation';
import { createGuestSupportClient } from './guest-http-client';
import { createGuestSupportController, type GuestOutcome, type GuestSnapshot, type GuestSupportController } from './guest-controller';
import type { GuestMessage } from './guest-contracts';
import { guestSupportLabels, type GuestSupportLabels } from './guest-labels';
import { generalSupportLabels } from './labels';
import './support.css';
import './guest-support.css';

type FocusTarget = 'email' | 'code' | 'subject' | 'composer' | 'heading';
type Perform = (target: FocusTarget, action: () => Promise<GuestOutcome | null>) => Promise<GuestOutcome | null>;

function GuestSupportSkeleton({ exactReference, thread, labels }: { exactReference: boolean; thread: boolean; labels: GuestSupportLabels }) {
  if (thread) return <div className='guest-support-panel support-glass support-glass-reading' data-guest-support-skeleton='thread' aria-hidden='true'>
    <div className='guest-support-access'>
      <Skeleton className='h-5 w-56' />
      <Skeleton className='h-5 w-4/5' />
      <div className='support-actions'><Skeleton className='h-11 w-28 rounded-lg' /><Skeleton className='h-11 w-28 rounded-lg' /></div>
    </div>
    <div className='support-detail'>
      <div className='support-ticket-heading'>
        <Skeleton className='h-8 w-3/5' />
        <Skeleton className='h-7 w-16' />
        <Skeleton className='h-12 w-44' />
        <div className='support-facts'><Skeleton className='h-12 w-24' /><Skeleton className='h-12 w-24' /></div>
      </div>
      <div className='support-message grid gap-3'><Skeleton className='h-5 w-36' /><Skeleton className='h-6 w-3/4' /></div>
      <div className='guest-support-step guest-support-reply'>
        <Skeleton className='h-5 w-20' />
        <Skeleton className='h-16' />
        <Skeleton className='h-11 w-32 rounded-lg' />
      </div>
    </div>
  </div>;
  return <div className='guest-support-step guest-support-panel support-glass support-glass-reading' data-guest-support-skeleton='contact' aria-hidden='true'>
    {exactReference ? <GuestContactFieldSkeleton hint={labels.referenceHint} /> : <fieldset className='guest-support-choice'>
      <legend className='relative'><span className='invisible'>{labels.chooseRequest}</span>
        <Skeleton className='absolute inset-x-0 top-1/2 h-4 -translate-y-1/2' />
      </legend>
      {[labels.newRequest, labels.returnRequest].map(label => <span key={label} className='guest-support-choice-placeholder'>
        <Skeleton className='size-5 shrink-0 rounded-full' />
        <span className='relative'><span className='invisible'>{label}</span>
          <Skeleton className='absolute inset-x-0 top-1/2 h-4 -translate-y-1/2' />
        </span>
      </span>)}
    </fieldset>}
    <GuestContactFieldSkeleton hint={exactReference ? labels.emailHint : labels.newEmailHint} />
    <Skeleton className='h-11 w-36 rounded-lg' />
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
        <Image src='/images/help/guide-write-request-wide.webp' fill unoptimized alt='' />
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
  const [hasRenderedThread, setHasRenderedThread] = useState(false);
  const [controller] = useState(() => createGuestSupportController(createGuestSupportClient('/api/general-support/guest', locale), { locale, ticketId }));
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
  const visiblePhase = !['checking', 'closing', 'concealed', 'unavailable'].includes(state.phase);
  useLayoutEffect(() => {
    if (content.current) content.current.hidden = !visiblePhase || document.hidden || controller.getSnapshot() !== state;
  }, [controller, state, visiblePhase]);
  useLayoutEffect(() => {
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
    intent.current = { target, outcome: result }; setFocusRevision(value => value + 1); return result;
  };
  async function created(action: () => Promise<GuestOutcome | null>) {
    const result = await action();
    if (result?.operation !== 'create' || !result.ticketId || !heading.current || document.hidden || !controller.isCurrent(result)) return;
    heading.current.focus();
    if (!document.hidden && controller.isCurrent(result)) router.replace(`/support/${result.ticketId}`);
  }
  async function changeContact() {
    const result = await perform('email', () => controller.close());
    if (result && controller.isCurrent(result) && ticketId) router.replace('/support');
  }
  const disabled = state.busy || state.loadingMore || state.uncertain || state.refreshRequired;
  const saved = state.notice === 'savedRequest' || state.notice === 'savedReply' || state.notice === 'savedReopen' || state.notice === 'closed' || state.notice === 'codeNotice';
  return <section className='general-support guest-support-flow' data-guest-support-phase={state.phase}
    aria-busy={state.busy || state.loadingMore}>
    <header className='guest-support-heading guest-support-panel support-glass support-glass-reading'><h1 ref={heading} id='guest-support-title' tabIndex={-1}>{labels.title}</h1>
      <p>{labels.intro}</p><p className='support-secondary'>{labels.scope}</p>
      <Link href='/account/support' className='support-back'>{labels.accountLink}</Link>
    </header>
    <span className='sr-only' role='status'>{pending ? generalSupportLabels[locale].loading : ''}</span>
    {state.busy ? <p className='support-notice' role='status'>{labels.working}</p>
      : state.loadingMore && <p className='support-notice' role='status'>{generalSupportLabels[locale].loading}</p>}
    {state.notice && state.notice !== 'codeNotice' && <p className='support-notice' role={saved ? 'status' : 'alert'}>{labels[state.notice]}</p>}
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
      <div ref={content} className='flow-root guest-support-panel support-glass support-glass-reading' hidden={!visiblePhase}>
        {state.phase === 'required' && <ContactForm state={state} controller={controller} labels={labels} fixedReference={ticketId}
          disabled={disabled} perform={perform} />}
        {state.phase === 'challenge' && <CodeForm state={state} controller={controller} labels={labels} locale={locale}
          disabled={disabled} perform={perform} onChangeContact={() => void changeContact()} />}
        {state.phase === 'mismatch' && <div className='guest-support-step'><p>{labels.mismatch}</p>
          <Button disabled={disabled} onClick={() => void perform('email', () => controller.close())}>{labels.close}</Button></div>}
        {(state.phase === 'compose' || state.phase === 'ticket') && state.binding && <>
          <div className='guest-support-access'><p>{labels.accessExpires}: <Timestamp value={state.binding.expiresAt} locale={locale} /></p>
            <p className='support-secondary'>{labels.accessHint}</p>
            <div className='support-actions'><Button variant='secondary' disabled={state.busy} onClick={() => void perform('heading', () => controller.refresh())}>{labels.refresh}</Button>
              <Button variant='secondary' disabled={state.busy} onClick={() => void perform('email', () => controller.close())}>{labels.close}</Button></div>
          </div>
          {state.phase === 'compose' && !state.ticketCreated && <section className='support-compose'>
            <h2 data-guest-focus='heading' tabIndex={-1}>{labels.newRequest}</h2>
            <form name='general-support-guest-create' onSubmit={event => { event.preventDefault(); void created(() => controller.create()); }}>
              <TextField name='subject' label={labels.subject} required maxLength={512} autoComplete='off' data-guest-focus='subject'
                disabled={disabled} value={state.subject} onChange={event => controller.edit({ subject: event.target.value })} />
              <MessageField data-guest-focus='composer' label={labels.message} value={state.body} disabled={disabled} onChange={body => controller.edit({ body })} />
              <p className='support-secondary'>{labels.privacy}</p><Button type='submit' disabled={disabled}>{labels.sendRequest}</Button>
            </form>
          </section>}
          {state.phase === 'ticket' && state.view && <GuestThread state={state} controller={controller} labels={labels} locale={locale}
            disabled={disabled} perform={perform} />}
        </>}
      </div>
    </div>
    {(!pending && ['concealed', 'unavailable', 'closing'].includes(state.phase) || state.refreshRequired
      || (state.phase === 'required' && (state.notice === 'bindingChanged' || state.notice === 'accessRequired'))) && !state.uncertain && !state.busy &&
      <Button variant='secondary' onClick={() => void perform('heading', () => controller.refresh())}>{labels.checkCurrent}</Button>}
    <Link href='/' className='support-back'>{labels.home}</Link>
  </section>;
}

function ContactForm({ state, controller, labels, fixedReference, disabled, perform }: {
  state: GuestSnapshot; controller: GuestSupportController; labels: GuestSupportLabels; fixedReference?: string; disabled: boolean; perform: Perform;
}) {
  const choiceId = useId();
  return <form name='general-support-guest-contact' className='guest-support-step' onSubmit={event => { event.preventDefault(); void perform('code', () => controller.sendCode()); }}>
    {!fixedReference && <fieldset className='guest-support-choice'><legend>{labels.chooseRequest}</legend>
      {(['new', 'existing'] as const).map(mode => <label key={mode} htmlFor={`${choiceId}-${mode}`}><input id={`${choiceId}-${mode}`} type='radio'
        name='requestMode' value={mode} checked={state.mode === mode} disabled={disabled} onChange={() => controller.edit({ mode })} />
        {mode === 'new' ? labels.newRequest : labels.returnRequest}</label>)}
    </fieldset>}
    {(fixedReference || state.mode === 'existing') && <TextField name='ticketReference' label={labels.reference} hint={labels.referenceHint}
      autoComplete='off' autoCapitalize='none' spellCheck={false} required maxLength={36} readOnly={!!fixedReference}
      pattern='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}'
      value={state.reference} disabled={disabled} onChange={event => controller.edit({ reference: event.target.value })} />}
    <TextField name='email' label={labels.email} hint={state.mode === 'existing' ? labels.emailHint : labels.newEmailHint}
      type='email' autoComplete='email' autoCapitalize='none' spellCheck={false} required maxLength={254} data-guest-focus='email'
      disabled={disabled} value={state.email} onChange={event => controller.edit({ email: event.target.value })} />
    <Button type='submit' disabled={disabled}>{labels.sendCode}</Button>
  </form>;
}
function CodeForm({ state, controller, labels, locale, disabled, perform, onChangeContact }: {
  state: GuestSnapshot; controller: GuestSupportController; labels: GuestSupportLabels; locale: Locale; disabled: boolean;
  perform: Perform; onChangeContact(): void;
}) {
  return <section className='guest-support-step'><h2 data-guest-focus='heading' tabIndex={-1}>{labels.codeTitle}</h2>
    <p role={state.notice === 'codeNotice' ? 'status' : undefined}>{labels.codeNotice}</p>
    <form name='general-support-guest-code' onSubmit={event => { event.preventDefault(); void perform('heading', () => controller.verify()); }}>
      <TextField name='code' label={labels.code} hint={labels.codeHint} autoComplete='one-time-code' inputMode='numeric'
        pattern='[0-9]{6}' required maxLength={6} data-guest-focus='code' value={state.code} disabled={disabled || state.codeExpired}
        onChange={event => controller.edit({ code: event.target.value })} />
      <Button type='submit' disabled={disabled || state.codeExpired}>{labels.verify}</Button>
    </form>
    {state.challenge && <p className='support-secondary'>{labels.codeExpires}: <Timestamp value={state.challenge.expiresAt} locale={locale} /></p>}
    <div className='support-actions'><Button variant='secondary' disabled={disabled || !state.resendReady || !state.email}
      onClick={() => void perform('code', () => controller.sendCode())}>{labels.resend}</Button>
      <Button variant='secondary' disabled={state.busy} onClick={onChangeContact}>{labels.changeContact}</Button></div>
    {!state.resendReady && state.challenge && <p className='support-secondary'>{labels.resendAt}: <Timestamp value={state.challenge.resendAt} locale={locale} /></p>}
    <p className='support-secondary'>{labels.restartHint}</p>
  </section>;
}
function Author({ message, labels }: { message: GuestMessage; labels: GuestSupportLabels }) {
  const role = message.author.role;
  return <><strong>{role === 'guest' ? labels.you : message.author.fullName ?? labels.nameUnavailable}</strong>
    <span>{role === 'admin' ? labels.admin : role === 'staff' ? labels.staff : labels.customer}</span></>;
}
function GuestThread({ state, controller, labels, locale, disabled, perform }: {
  state: GuestSnapshot; controller: GuestSupportController; labels: GuestSupportLabels; locale: Locale; disabled: boolean; perform: Perform;
}) {
  const view = state.view!;
  return <article className='support-detail'>
    <header className='support-ticket-heading'><h2 data-guest-focus='heading' tabIndex={-1}>{view.ticket.subject}</h2>
      <span className='support-status' data-status={view.ticket.status}>{labels[view.ticket.status]}</span>
      <p className='guest-support-reference'><span>{labels.reference}</span><code>{view.ticket.id}</code></p>
      <dl className='support-facts'><div><dt>{labels.created}</dt><dd><Timestamp value={view.ticket.createdAt} locale={locale} /></dd></div>
        <div><dt>{labels.updated}</dt><dd><Timestamp value={view.ticket.updatedAt} locale={locale} /></dd></div></dl>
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
    {view.ticket.status === 'resolved' && <><p className='support-secondary'>{labels.resolvedHint}</p>
      <Button disabled={disabled} onClick={() => void perform('heading', () => controller.reopen())}>{labels.reopen}</Button></>}
    <form name='general-support-guest-reply' className='guest-support-step guest-support-reply' onSubmit={event => { event.preventDefault(); void perform('composer', () => controller.reply()); }}>
      <MessageField data-guest-focus='composer' label={labels.reply} rows={2} value={state.body} disabled={disabled} onChange={body => controller.edit({ body })} />
      <p className='support-secondary'>{labels.privacy}</p><p className='support-secondary'>{labels.replyHere}</p>
      <Button type='submit' disabled={disabled}>{labels.sendReply}</Button>
    </form>
  </article>;
}

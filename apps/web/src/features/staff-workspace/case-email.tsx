'use client';

import { Button } from '@/components/controls/button';
import { NativeSelect } from '@/components/controls/native-select';
import { Timestamp } from '@/components/formatting/timestamp';
import { Link } from '@/localization/navigation';
import type { CaseEmailAction } from './case-email-contract';
import { useCaseEmail } from './case-email-client';
import { useWorkspaceActionToast } from './action-feedback';
import { useWorkspace } from './context';
import { CaseEmailSkeleton } from './workspace-page-skeleton';

export function AdminCaseEmailPage() {
  const { controller, state: workspace, locale, labels } = useWorkspace();
  const { state, refresh, selectMailbox, nextPage, previousPage, hasPreviousPage, run } = useCaseEmail();
  const toast = useWorkspaceActionToast(controller), copy = labels.caseEmail;
  if (workspace.phase !== 'active' || workspace.admission?.membership.role !== 'admin') return null;
  if (state.phase === 'loading') return <CaseEmailSkeleton labels={labels} />;
  const data = state.data, mailbox = data?.mailboxes.find(item => item.id === data.selectedMailboxId);
  const busy = (action: CaseEmailAction, messageId: string | null = null) => state.pending
    || Boolean(data?.operations.some(job => job.action === action && job.messageId === messageId && ['queued', 'running'].includes(job.status)));
  async function act(action: CaseEmailAction, messageId: string | null = null) {
    if (!mailbox) return;
    const job = await run(action, mailbox.id, messageId);
    if (!job) return;
    const queued = job.status === 'queued' || job.status === 'running';
    toast({ title: queued ? action === 'checkReplies' ? copy.queuedReply : action === 'retryOriginal' ? copy.queuedRetry : copy.queuedVerify
      : copy.operationStates[job.status], description: queued ? copy.queuedDescription : undefined,
      variant: job.status === 'failed' ? 'error' : 'info' });
  }
  return <section className='grid min-w-0 gap-3' aria-labelledby='case-email-title' data-case-email-view=''>
    <header className='workspace-panel flex flex-wrap items-center justify-between gap-2'>
      <div><h1 id='case-email-title'>{copy.title}</h1><p className='workspace-muted'>{copy.description}</p></div>
      <Button type='button' variant='secondary' disabled={state.pending} onClick={refresh}>{copy.refresh}</Button>
    </header>
    {state.phase === 'denied' || state.phase === 'error' ? <div className='workspace-panel' role='alert'>
      {state.phase === 'denied' ? copy.denied : copy.loadFailed}
    </div> : !data?.available ? <div className='workspace-panel' role='status'>
      <h2>{copy.notConnected}</h2><p>{copy.importOff}</p>
    </div> : <>
      <section className='workspace-panel grid gap-3' aria-label={copy.mailbox}>
        <div className='flex flex-wrap items-end justify-between gap-3'>
          <label className='grid min-w-0 max-w-full gap-1'>{copy.mailbox}
            <NativeSelect className='workspace-select max-w-full' containerClassName='w-full' value={mailbox?.id ?? ''} disabled={state.pending}
              onChange={event => selectMailbox(event.target.value)}>
              {data.mailboxes.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </NativeSelect>
          </label>
          {mailbox?.canCheckReplies && <Button type='button' disabled={busy('checkReplies')}
            data-case-email-action='checkReplies' onClick={() => { void act('checkReplies'); }}>{copy.checkReplies}</Button>}
        </div>
        <dl><dt className='workspace-muted'>{copy.lastCheck}</dt><dd>{mailbox?.lastSuccessfulCheck
          ? <Timestamp value={mailbox.lastSuccessfulCheck} locale={locale} /> : copy.noSuccessfulCheck}</dd></dl>
      </section>
      <section className='workspace-panel' aria-label={copy.onPage}>
        <h2>{copy.onPage}</h2><div className='workspace-summary-strip'>
          {[[copy.waiting, data.messages.filter(item => item.conversation === 'waiting').length],
            [copy.needsReview, data.messages.filter(item => item.conversation === 'review').length],
            [copy.needsRetry, data.messages.filter(item => item.original === 'failed').length]].map(([label, count]) =>
            <div className='workspace-summary-item' key={label}><span>{label}</span><strong>{count}</strong></div>)}
        </div>
      </section>
      {state.feedback && <p className='workspace-panel' role={state.feedback === 'queued' ? 'status' : 'alert'}>
        {state.feedback === 'queued' ? copy.queuedDescription : copy[state.feedback]}</p>}
      <div className='grid min-w-0 gap-3 lg:grid-cols-2 2xl:grid-cols-3'>
        {data.messages.map(row => <article className='workspace-panel grid content-start gap-3' key={row.id} data-case-email-message={row.id}>
          <header><h2>{row.case ? <Link href={`/staff/work/conversations/${row.case.id}`}>{row.case.reference}</Link> : copy.unmatchedCase}</h2>
            <p className='workspace-muted'>{copy.received}: <Timestamp value={row.receivedAt} locale={locale} /></p></header>
          <dl className='grid gap-2'>
            <div><dt className='workspace-muted'>{copy.conversation}</dt><dd>{copy.conversationStates[row.conversation]}</dd></div>
            <div><dt className='workspace-muted'>{copy.original}</dt><dd>{copy.originalStates[row.original]}</dd></div>
            <div><dt className='workspace-muted'>{copy.verification}</dt><dd>{row.verification ? <>
              {copy.verificationStates[row.verification.state]}<br /><Timestamp value={row.verification.checkedAt} locale={locale} />
            </> : copy.neverChecked}</dd></div>
            {row.reason && <div><dt className='workspace-muted'>{copy.reason}</dt><dd>{copy.reasons[row.reason]}</dd></div>}
          </dl>
          {(row.canRetry || row.canVerify) && <div className='workspace-actions' aria-label={copy.actions}>
            {row.canRetry && <Button type='button' variant='secondary' disabled={busy('retryOriginal', row.id)}
              data-case-email-action='retryOriginal' onClick={() => { void act('retryOriginal', row.id); }}>{copy.retryOriginal}</Button>}
            {row.canVerify && <Button type='button' variant='secondary' disabled={busy('verifyOriginal', row.id)}
              data-case-email-action='verifyOriginal' onClick={() => { void act('verifyOriginal', row.id); }}>{copy.verifyOriginal}</Button>}
          </div>}
        </article>)}
      </div>
      {!data.messages.length && <p className='workspace-panel'>{copy.empty}</p>}
      {(hasPreviousPage || data.nextAfter) && <nav className='workspace-actions' aria-label={copy.actions}>
        <Button type='button' variant='secondary' disabled={state.pending || !hasPreviousPage} onClick={previousPage}>{copy.previous}</Button>
        <Button type='button' variant='secondary' disabled={state.pending || !data.nextAfter} onClick={nextPage}>{copy.next}</Button>
      </nav>}
      {!!data.operations.length && <section className='workspace-panel' aria-labelledby='case-email-operations'>
        <h2 id='case-email-operations'>{copy.operations}</h2><ul aria-live='polite' aria-relevant='additions text'>
          {data.operations.map(job => <li key={job.id} className='workspace-task flex-wrap' data-case-email-operation={job.id}>
            <div><strong>{copy[job.action]}</strong><p>{copy.operationStates[job.status]}</p>
              <p className='workspace-muted break-all'>{copy.operationId}: {job.id}</p></div>
            <span className='workspace-muted'>{copy.updated}: <Timestamp value={job.updatedAt} locale={locale} /></span>
          </li>)}
        </ul>
      </section>}
    </>}
  </section>;
}

'use client';

import { useRef, useState, type ReactNode } from 'react';
import { Activity, CalendarClock, ChevronRight, KeyRound, Mail, RefreshCw, ScanLine, Server, X } from 'lucide-react';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/controls/dialog';
import { Button } from '@/components/controls/button';
import { Timestamp } from '@/components/formatting/timestamp';
import { useWorkspace } from '../staff-workspace/context';
import en from '../../../message-catalogs/engineering-settings/en.json';
import sw from '../../../message-catalogs/engineering-settings/sw.json';
import { useEngineeringSettings } from './client';
import { EngineeringHealthDetails } from './health-details';
import type { Metric } from './resource-usage';
import { ResourceDashboard, type ReportPanel } from './resource-dashboard';
import './dashboard.css';

type Panel = ReportPanel | 'mail';

function Item({ label, children }: { label: string; children: ReactNode }) {
  return <div className='min-w-0'><dt className='workspace-muted break-words'>{label}</dt><dd className='break-words'>{children}</dd></div>;
}

export function AdminEngineeringPage() {
  const settings = useEngineeringSettings();
  const { state } = useWorkspace();
  return settings.allowed ? <Dashboard key={state.epoch} settings={settings}/> : null;
}

function Dashboard({ settings }: { settings: ReturnType<typeof useEngineeringSettings> }) {
  const { locale } = useWorkspace();
  const { state, refresh, reauthenticate } = settings;
  const [metric, setMetric] = useState<Metric>('memory');
  const [detail, setDetail] = useState<{ panel: Panel; opener: HTMLElement } | null>(null);
  const fallbackRef = useRef<HTMLHeadingElement>(null);
  const panel = detail?.panel;
  function open(panel: Panel, opener: HTMLElement) { setDetail({ panel, opener }); }
  const copy = locale === 'sw' ? sw : en;
  const d = copy.dashboard;
  const health = state.health.data, worker = health?.mailWorker;
  const number = (value: number | null | undefined) => value === null || value === undefined ? copy.notReported
    : new Intl.NumberFormat(locale === 'sw' ? 'sw-TZ' : 'en-US').format(value);
  const time = (value: string | null | undefined) => value ? <Timestamp value={value} locale={locale} /> : copy.notReported;
  const busy = state.health.phase === 'loading';
  const titles = { web: copy.webContainer, mailWorker: copy.mailContainer, documentWorker: copy.documentContainer,
    mail: copy.mailWorker, host: copy.appAndHost,
    documents: copy.documents, credentials: copy.credentials, schedules: copy.schedules, providers: copy.providersAndArchives,
    containers: copy.containers };
  const status = (key: Panel, Icon: typeof Mail, label: string, result: string) =>
    <button type='button' data-open-report={key} aria-haspopup='dialog' onClick={event => open(key, event.currentTarget)}>
      <Icon size={21} aria-hidden='true'/><span className='grid min-w-0 gap-0.5 text-left'>
        <strong>{label}</strong><span className='workspace-muted'>{result}</span>
      </span><ChevronRight size={17} aria-hidden='true'/>
    </button>;
  const schedules = Object.values(health?.schedules ?? {});
  const credentials = Object.values(health?.credentials ?? {});
  const providers = health ? [...Object.values(health.providers), health.suppression, health.archives] : [];
  const old = state.health.phase === 'loading' ? copy.loading : d.noCurrent;
  return <section className='engineering-dashboard grid min-w-0 gap-4' aria-labelledby='engineering-title' data-engineering-view=''
    aria-busy={busy}>
    <header className='engineering-header'>
      <h1 ref={fallbackRef} tabIndex={-1} id='engineering-title'>{copy.title}</h1>
      <p className='workspace-muted' role='status'>
        {health ? <>{d.hostMeasured} {time(health.hostResources.observedAt)} · {copy.checkedAt} {time(health.checkedAt)} · {d.auto}</> : state.health.phase === 'loading' ? copy.loading : null}
      </p>
      <Button variant='secondary' disabled={busy} data-engineering-refresh=''
        aria-label={copy.refresh} onClick={refresh}>
        <RefreshCw size={16} aria-hidden='true'/><span>{copy.refresh}</span>
      </Button>
    </header>
    {state.health.phase === 'loading' && <div className='h-64 rounded-xl bg-muted motion-safe:animate-pulse' aria-hidden='true'/>}
    {state.health.phase === 'error' && <p className='workspace-panel' role='alert'>{copy.loadFailed}</p>}
    {state.health.phase === 'strong-sign-in' && <div className='workspace-panel grid gap-2' role='status'>
      <p>{copy.strongSignIn}</p><Button variant='secondary' onClick={() => { setDetail(null); reauthenticate(); }}>{copy.signIn}</Button>
    </div>}

    {health && <ResourceDashboard health={health} locale={locale} copy={copy} open={open} metric={metric} setMetric={setMetric}/>}
    <section aria-labelledby='engineering-services' className='grid min-w-0 gap-2'>
      <h2 id='engineering-services'>{d.operations}</h2>
      <div className='engineering-services'>
        {status('host', Server, copy.appAndHost, health?.app.freshness === 'current'
          ? health.app.ready ? copy.healthDetails.readiness.ready : copy.healthDetails.readiness.blocked : old)}
        {status('mail', Mail, copy.mailWorker, worker?.phase ? copy.phases[worker.phase] + (worker.queue.freshness === 'current'
          && worker.queue.queuedCount !== null ? ' · ' + copy.queueCount + ' ' + number(worker.queue.queuedCount) : '') : old)}
        {status('documents', ScanLine, copy.documents, health?.scanner.freshness === 'current'
          ? health.scanner.inventoryMatches ? d.inventory : d.unexpected : old)}
        {status('schedules', CalendarClock, copy.schedules, schedules.length && schedules.every(row => row.freshness === 'current')
          ? schedules.some(row => row.lastResult === 'failed') ? copy.healthDetails.results.failed
            : d.activeSchedules + ' ' + schedules.filter(row => row.enabled && row.active).length + ' / ' + schedules.length : old)}
        {status('credentials', KeyRound, copy.credentials, health ? d.available + ' ' +
          credentials.filter(row => row.freshness === 'current' && row.expiresAt).length + ' / ' + credentials.length : old)}
        {status('providers', Activity, copy.providersAndArchives, providers.some(row => row.freshness === 'current') ? providers.some(row => row.freshness === 'current'
          && row.readiness === 'blocked') ? copy.healthDetails.readiness.blocked : copy.healthDetails.readiness.ready + ' ' +
            providers.filter(row => row.freshness === 'current' && row.readiness === 'ready').length + ' / ' + providers.length : old)}
      </div>
    </section>
    <Dialog open={!!detail} onOpenChange={value => { if (!value) { setDetail(null); } }}>
      {detail && panel && <DialogContent lang={locale} className='workspace-dialog engineering-detail' aria-describedby={undefined}
        returnFocus={{ opener: detail.opener, fallbackRef }}>
        <header className='flex items-center justify-between gap-3'>
          <DialogTitle>{titles[panel]}</DialogTitle>
          <DialogClose asChild><Button variant='secondary' size='icon' data-close-report='' aria-label={d.close}>
            <X aria-hidden='true'/></Button></DialogClose>
        </header>
        <div className='min-h-0 overflow-y-auto overscroll-contain'>
          {panel === 'mail' && <section className='workspace-panel grid gap-3' aria-labelledby='engineering-mail-worker' aria-busy={state.health.phase === 'loading'}>
            <h2 className='sr-only' id='engineering-mail-worker'>{copy.mailWorker}</h2>
            {!worker ? <p>{state.health.phase === 'loading' ? copy.loading : copy.workerUnavailable}</p>
              : worker.status !== 'reported' ? <p>{worker.reason === 'invalid-worker-status' ? copy.invalidWorker : copy.workerUnavailable}</p> : <>
                <p>{copy.workerReported}</p>
                <dl className='grid gap-3 sm:grid-cols-2'>
                  <Item label={copy.phase}>{worker.phase ? copy.phases[worker.phase] : copy.notReported}</Item>
                  <Item label={copy.concurrency}>{number(worker.concurrency)}</Item>
                  <Item label={copy.sendRate}>{number(worker.sendStartsPerSecond)}</Item>
                  <Item label={copy.queueCount}>{number(worker.queue.queuedCount)}</Item>
                  <Item label={copy.queueObservedAt}>{time(worker.queue.observedAt)}</Item>
                  <Item label={copy.queueFreshness}>{copy.freshness[worker.queue.freshness]}</Item>
                  <Item label={copy.queueAge}>{number(worker.queue.ageMilliseconds === null ? null : Math.floor(worker.queue.ageMilliseconds / 1000))}</Item>
                  <Item label={copy.oldestQueuedAt}>{time(worker.queue.oldestQueuedAt)}</Item>
                  <Item label={copy.nextDueAt}>{time(worker.queue.nextDueAt)}</Item>
                  <Item label={copy.lastOutcome}>{worker.lastOutcome ? <>{copy.outcomes[worker.lastOutcome.state]}<br />
                    {time(worker.lastOutcome.at)}</> : copy.notReported}</Item>
                </dl><p className='workspace-muted text-sm'>{copy.nextDueHelp}</p>
                <p className='workspace-muted text-sm'>{copy.deliveryHelp}</p>
              </>}
          </section>}
          {panel !== 'mail' && (health
            ? <EngineeringHealthDetails health={health} locale={locale} panel={panel}/> : <p>{copy.loadFailed}</p>)}
        </div>
      </DialogContent>}
    </Dialog>
  </section>;
}

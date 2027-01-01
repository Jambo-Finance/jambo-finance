'use client';

import type { ReactNode } from 'react';
import { Activity, Archive, Boxes, CalendarClock, Check, ChevronDown, CircleAlert, CircleHelp,
  Clock3, Database, FileScan, Globe, KeyRound, Mail, ScanLine, Server,
  ShieldCheck, TriangleAlert, type LucideIcon } from 'lucide-react';
import { Timestamp } from '@/components/formatting/timestamp';
import type { EngineeringHealthObservation, EngineeringHealthReadResult } from '@/server/engineering-settings/health-contracts';
import type { ReportPanel } from './resource-dashboard';
import { formatMemory, memoryPercentage, resourceUsage } from './resource-usage';
import en from '../../../message-catalogs/engineering-settings/en.json';
import sw from '../../../message-catalogs/engineering-settings/sw.json';

type Tone = 'ok' | 'warning' | 'error' | 'unknown' | 'info';
type Observation = EngineeringHealthObservation | EngineeringHealthReadResult['mailWorker']['queue'];

function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  const Icon = { ok: Check, warning: TriangleAlert, error: CircleAlert, unknown: CircleHelp, info: Clock3 }[tone];
  return <span className="engineering-status" data-tone={tone}><Icon size={16} aria-hidden />{children}</span>;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

function Report({ icon: Icon, title, status, children, detail }: {
  icon: LucideIcon; title: string; status?: ReactNode; children?: ReactNode; detail?: string;
}) {
  return <article className="engineering-report" data-detail={detail}>
    <div className="engineering-report-title">
      <Icon size={20} aria-hidden /><h3>{title}</h3>{status}
    </div>
    {children}
  </article>;
}

function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  return <details className="engineering-disclosure">
    <summary>{label}<ChevronDown size={17} aria-hidden /></summary>
    <dl className="engineering-rows">{children}</dl>
  </details>;
}

/** A ratio has a gauge only when both the reading and its scale are known. */
function Gauge({ label, value, share, note }: { label: string; value: string; share: number | null; note?: string }) {
  return <div className="engineering-gauge">
    <div><span>{label}</span><strong>{value}</strong></div>
    {share !== null && share >= 0 && share <= 100 &&
      <meter aria-label={label} min={0} max={100} value={share} />}
    {note && <span>{note}</span>}
  </div>;
}

export function EngineeringHealthDetails({ health, locale, panel }: {
  panel: ReportPanel | 'mail'; health: EngineeringHealthReadResult; locale: 'en' | 'sw';
}) {
  const copy = locale === 'sw' ? sw : en;
  const h = copy.healthDetails, d = copy.dashboard, texts = copy.inspection;
  const language = locale === 'sw' ? 'sw-TZ' : 'en-US';
  const number = (value: number | null) => value === null ? copy.notReported : new Intl.NumberFormat(language).format(value);
  const percent = (value: number | null) => value === null ? copy.notReported
    : new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 2 }).format(value / 100);
  const bytes = (value: number | null) => value === null ? copy.notReported : formatMemory(value, language);
  const time = (value: string | null) => value === null ? copy.notReported : <Timestamp value={value} locale={locale} />;
  const boolean = (value: boolean | null) => value === null ? copy.notReported : value ? h.yes : h.no;
  const duration = (ms: number) => {
    const seconds = Math.floor(ms / 1000);
    const part = (value: number, unit: string) => new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'short' }).format(value);
    return seconds < 60 ? part(seconds, 'second') : seconds < 3600
      ? part(Math.floor(seconds / 60), 'minute') + ' ' + part(seconds % 60, 'second')
      : part(Math.floor(seconds / 3600), 'hour') + ' ' + part(Math.floor(seconds / 60) % 60, 'minute');
  };
  const freshness = (value: Observation) => value.freshness === 'current' ? null :
    <Status tone={value.freshness === 'unavailable' ? 'unknown' : 'warning'}>
      {value.freshness === 'stale' ? texts.stale : value.freshness === 'unavailable' ? texts.missing : h.clockMismatch}
    </Status>;
  function observation(value: Observation, extra?: ReactNode, missing = copy.missingReport) {
    if ('status' in value && value.status !== 'reported') {
      return <p className="engineering-note">{value.reason === 'invalid-report' ? h.invalidReport
        : value.reason === 'clock-mismatch' ? h.clockMismatch : missing}</p>;
    }
    return <Disclosure label={texts.diagnostics}>
      <Row label={h.observedAt}>{time(value.observedAt)}</Row>
      <Row label={h.freshness}>{copy.freshness[value.freshness]}</Row>
      <Row label={h.ageSeconds}>{number(value.ageMilliseconds === null ? null : Math.floor(value.ageMilliseconds / 1000))}</Row>
      {extra}
    </Disclosure>;
  }
  const availability = (value: EngineeringHealthObservation & { ready: boolean | null }) =>
    freshness(value) ?? <Status tone={value.ready === null ? 'unknown' : value.ready ? 'ok' : 'error'}>
      {value.ready === null ? copy.notReported : value.ready ? h.readiness.ready : h.readiness.blocked}
    </Status>;
  function memoryGauge(used: number | null, limit: number | null, host = false) {
    const share = memoryPercentage(used, limit);
    return <Gauge label={d.memory} value={share === null ? bytes(used) : percent(share)} share={share}
      note={share !== null ? bytes(used) + ' / ' + bytes(limit) + (host ? '' : ' ' + texts.meterLimit)
        : !host && !limit ? d.noLimit : copy.notReported}/>;
  }
  const host = health.hostResources, scanner = health.scanner, worker = health.mailWorker;
  const containers = [['web', copy.webContainer, Globe], ['mailWorker', copy.mailContainer, Mail],
    ['documentWorker', copy.documentContainer, FileScan]] as const;
  const credentials = [[copy.webStorage, health.credentials.webStorage], [copy.documentStorage, health.credentials.documentWorkerStorage],
    [copy.mailProviderAccess, health.credentials.mailProvider]] as const;
  const schedules = [[copy.scannerSchedule, health.schedules.scannerRefresh], [copy.storageSchedule, health.schedules.storageRenewal]] as const;
  const providers = [[copy.mailProvider, health.providers.mail, Mail], [copy.storageProvider, health.providers.storage, Database],
    [copy.suppression, health.suppression, ShieldCheck], [copy.archives, health.archives, Archive]] as const;
  const headerId = panel === 'mail' ? 'engineering-mail-worker' : 'engineering-' + panel + '-title';
  const wrap = (label: string, children: ReactNode) => <section className="engineering-inspection" aria-labelledby={headerId}>
    <h2 className="sr-only" id={headerId}>{label}</h2>{children}
  </section>;

  if (panel === 'host') return wrap(copy.appAndHost, <>
    <Report title={texts.server} icon={Server} status={freshness(host) ?? <Status tone="info">{time(host.observedAt)}</Status>}>
      {host.freshness === 'current' && <>
        <div className="engineering-gauges">
          {memoryGauge(host.memoryUsedBytes, host.memoryTotalBytes, true)}
          <Gauge label={h.cpu} value={percent(host.cpuPercent)} share={host.cpuPercent} />
        </div>
        <dl className="engineering-rows">
          <Row label={d.freeDisk}>{bytes(host.diskFreeBytes)}</Row>
          {memoryPercentage(host.memoryUsedBytes, host.memoryTotalBytes) !== null &&
            <Row label={texts.capacity}>{bytes(host.memoryTotalBytes! - host.memoryUsedBytes!)}</Row>}
        </dl>
      </>}
      {observation(host, <>
        <Row label={h.cpu}>{percent(host.cpuPercent)}</Row>
        <Row label={h.memoryUsed}>{number(host.memoryUsedBytes)}</Row>
        <Row label={h.memoryCapacity}>{number(host.memoryTotalBytes)}</Row>
        <Row label={h.diskFree}>{number(host.diskFreeBytes)}</Row>
      </>)}
    </Report>
    <Report title={copy.app} icon={Activity} status={availability(health.app)}>
      {observation(health.app)}
    </Report>
  </>);

  if (panel === 'mail') {
    const queue = worker.queue, outcome = worker.lastOutcome;
    if (worker.status !== 'reported') return wrap(copy.mailWorker,
      <p className="engineering-note">{worker.reason === 'invalid-worker-status' ? copy.invalidWorker : copy.workerUnavailable}</p>);
    return wrap(copy.mailWorker, <>
      <Report title={copy.phase} icon={Mail} status={<Status tone={worker.phase === 'degraded' ? 'warning' : 'info'}>
        {worker.phase ? copy.phases[worker.phase] : copy.notReported}</Status>}>
        <dl className="engineering-rows">
          <Row label={copy.lastOutcome}>{outcome ? <>
            <Status tone={outcome.state === 'failed' ? 'error' : outcome.state === 'accepted' ? 'ok' : 'unknown'}>
              {copy.outcomes[outcome.state]}</Status><br/>{time(outcome.at)}</> : copy.notReported}</Row>
        </dl>
        <Disclosure label={texts.limits}><Row label={copy.concurrency}>{number(worker.concurrency)}</Row>
          <Row label={copy.sendRate}>{number(worker.sendStartsPerSecond)}</Row></Disclosure>
      </Report>
      <Report title={texts.queue} icon={Boxes} status={freshness(queue) ?? <Status tone="info">{time(queue.observedAt)}</Status>}>
        {queue.ageMilliseconds !== null && queue.freshness !== 'current' &&
          <p className="engineering-warning">{texts.age} · {duration(queue.ageMilliseconds)} · {time(queue.observedAt)}</p>}
        <dl className="engineering-rows">
          <Row label={copy.queueCount}>{number(queue.queuedCount)}</Row>
          <Row label={copy.nextDueAt}>{time(queue.nextDueAt)}</Row>
          <Row label={copy.oldestQueuedAt}>{time(queue.oldestQueuedAt)}</Row>
        </dl>
        {observation(queue)}
      </Report>
      <div className="engineering-note"><p>{copy.deliveryHelp}</p><p>{copy.nextDueHelp}</p></div>
    </>);
  }

  if (panel === 'schedules') return wrap(copy.schedules, schedules.map(([label, value]) => {
    const result = value.lastResult;
    const status = freshness(value) ?? <Status tone={result === 'failed' ? 'error' : result === 'success' ? 'ok'
      : result === 'running' ? 'info' : 'unknown'}>{copy.lastResult} · {result ? h.results[result] : copy.notReported}</Status>;
    return <Report key={label} title={label} icon={CalendarClock} status={status}>
      {value.status === 'reported' && <>
        <dl className="engineering-rows">
          <Row label={copy.nextRun}>{time(value.nextRunAt)}</Row>
          <Row label={copy.lastFinished}>{time(value.lastFinishedAt)}</Row>
          <Row label={h.scheduleActive}><Status tone={value.active === null || value.freshness !== 'current' ? 'unknown' : value.active ? 'ok' : 'warning'}>
            {boolean(value.active)}</Status></Row>
        </dl>
        {value.freshness !== 'current' && <p className="engineering-note">{copy.freshness[value.freshness]}</p>}
      </>}
      {observation(value, <>
        <Row label={copy.scheduleEnabled}>{boolean(value.enabled)}</Row>
        <Row label={copy.lastTriggered}>{time(value.lastTriggeredAt)}</Row>
        <Row label={copy.lastResult}>{result ? h.results[result] : copy.notReported}</Row>
      </>)}
    </Report>;
  }));

  if (panel === 'documents') {
    const published = Date.parse(scanner.definitionsPublishedAt ?? ''), expires = Date.parse(scanner.definitionsExpireAt ?? '');
    const remaining = expires - Date.parse(health.checkedAt);
    return wrap(copy.documents, <>
      <Report icon={FileScan} title={copy.documentWorker} status={availability(health.documentWorker)}>
        {observation(health.documentWorker)}
      </Report>
      <Report icon={ScanLine} title={copy.scanner} status={freshness(scanner) ??
        <Status tone={scanner.inventoryMatches === null ? 'unknown' : scanner.inventoryMatches ? 'ok' : 'error'}>
          {scanner.inventoryMatches === null ? copy.notReported : scanner.inventoryMatches ? d.inventory : d.unexpected}
        </Status>}>
        {scanner.freshness === 'current' && Number.isFinite(remaining) && <div className="engineering-expiry">
          {remaining <= 0 ? <Status tone="error">{texts.expired}</Status>
            : <Gauge label={texts.definitionLife} value={duration(remaining)}
              share={expires > published ? remaining * 100 / (expires - published) : null}/>}
        </div>}
        {scanner.status === 'reported' && <dl className="engineering-rows">
          <Row label={copy.definitionsExpire}>{time(scanner.definitionsExpireAt)}</Row>
          <Row label={copy.definitionsVerified}>{time(scanner.definitionsVerifiedAt)}</Row>
          <Row label={copy.definitionsPublished}>{time(scanner.definitionsPublishedAt)}</Row>
        </dl>}
        {observation(scanner, <Row label={h.inventoryMatches}>{boolean(scanner.inventoryMatches)}</Row>)}
      </Report>
    </>);
  }

  if (panel === 'credentials') return wrap(copy.credentials, <>
    {credentials.map(([label, value]) => <Report key={label} icon={KeyRound} title={label}
      status={freshness(value) ?? (value.expiresAt && Date.parse(value.expiresAt) <= Date.parse(health.checkedAt)
        ? <Status tone="error">{texts.expired}</Status> : null)}>
      {value.status === 'reported' && <dl className="engineering-rows">
        <Row label={copy.expiresAt}>{time(value.expiresAt)}</Row>
        <Row label={copy.lastVerified}>{time(value.lastVerifiedAt)}</Row>
      </dl>}
      {observation(value)}
    </Report>)}
    <div className="engineering-note"><p>{copy.credentialHelp}</p><p>{h.credentialEvidence}</p></div>
  </>);

  if (panel === 'providers') return wrap(copy.providersAndArchives, <>
    {providers.map(([label, value, icon]) => <Report key={label} icon={icon} title={label} status={freshness(value) ??
      <Status tone={value.readiness === 'ready' ? 'ok' : value.readiness === 'blocked' ? 'error' : 'unknown'}>
        {value.readiness === null ? copy.notReported : h.readiness[value.readiness]}
      </Status>}>
      {value.reason !== 'missing-report' && observation(value)}
    </Report>)}
    {providers.some(([, value]) => value.reason === 'missing-report') && <p className="engineering-note">{copy.missingReport}</p>}
  </>);

  const memory = resourceUsage(health, 'memory'), cpu = resourceUsage(health, 'cpu');
  return wrap(copy.containers, <>
    {containers.filter(([key]) => panel === 'containers' || key === panel).map(([key, label, icon]) => {
      const value = health.containers[key], resources = value.resources;
      const current = value.freshness === 'current';
      const failed = value.health === 'unhealthy' || value.outOfMemory === true;
      return <Report key={key} icon={icon} title={label} detail={key} status={freshness(value) ??
        <Status tone={failed ? 'error' : !value.state ? 'unknown' : value.state === 'running' ? 'ok' : 'warning'}>
          {value.state ? h.states[value.state] : copy.notReported}
        </Status>}>
        {current && <>
          <div className="engineering-gauges">
            {memoryGauge(resources.memoryUsedBytes, resources.memoryLimitBytes)}
            <Gauge label={h.cpu} value={percent(resources.cpuPercent)} share={null} note={h.cpuHelp}/>
          </div>
          <dl className="engineering-rows">
            <Row label={h.containerCheck}><Status tone={value.health === 'healthy' ? 'ok'
              : value.health === 'unhealthy' ? 'error' : 'unknown'}>
              {value.health ? h.checks[value.health] : copy.notReported}</Status></Row>
            <Row label={h.restarts}>{number(value.restartCount)}</Row>
            <Row label={h.outOfMemory}>{value.outOfMemory ? <Status tone="error">{h.yes}</Status> : boolean(value.outOfMemory)}</Row>
          </dl>
          {panel !== 'containers' && <div className="engineering-gauges">
            {[memory, cpu].map((report, index) => {
              const share = report.columns.find(row => row.id === key)?.share;
              const ratio = share == null ? null : share * 100;
              return <Gauge key={index} label={index ? d.shareCpu : d.shareMemory} value={percent(ratio)} share={ratio}/>;
            })}
          </div>}
        </>}
        {observation(value, <>
          {!current && <>
            <Row label={h.state}>{value.state ? h.states[value.state] : copy.notReported}</Row>
            <Row label={h.containerCheck}>{value.health ? h.checks[value.health] : copy.notReported}</Row>
            <Row label={h.restarts}>{number(value.restartCount)}</Row>
            <Row label={h.outOfMemory}>{boolean(value.outOfMemory)}</Row>
            <Row label={h.cpu}>{percent(resources.cpuPercent)}</Row>
          </>}
          <Row label={h.memoryUsed}>{number(resources.memoryUsedBytes)}</Row>
          <Row label={h.memoryLimit}>{number(resources.memoryLimitBytes)}</Row>
        </>, copy.containerMissing)}
      </Report>;
    })}
  </>);
}

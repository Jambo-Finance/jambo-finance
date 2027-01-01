'use client';

import type { ReactNode } from 'react';
import { Timestamp } from '@/components/formatting/timestamp';
import type { EngineeringHealthObservation, EngineeringHealthReadResult } from '@/server/engineering-settings/health-contracts';
import type { ReportPanel } from './resource-dashboard';
import { formatMemory, memoryPercentage, resourceUsage } from './resource-usage';
import { ResourceRing } from './resource-charts';
import en from '../../../message-catalogs/engineering-settings/en.json';
import sw from '../../../message-catalogs/engineering-settings/sw.json';

function Item({ label, children }: { label: string; children: ReactNode }) {
  return <div className='min-w-0'><dt className='workspace-muted break-words'>{label}</dt><dd className='break-words'>{children}</dd></div>;
}

function Observation({ value, locale, copy, missingLabel = copy.missingReport }: {
  value: EngineeringHealthObservation; locale: 'en' | 'sw'; copy: typeof en; missingLabel?: string;
}) {
  const message = value.status === 'reported' ? copy.healthDetails.reportReceived
    : value.reason === 'invalid-report' ? copy.healthDetails.invalidReport
      : value.reason === 'clock-mismatch' ? copy.healthDetails.clockMismatch : missingLabel;
  return <div className='grid gap-2'>
    <p className='workspace-muted'>{message}</p>
    <dl className='grid gap-2 sm:grid-cols-2'>
      <Item label={copy.healthDetails.observedAt}>{value.observedAt
        ? <Timestamp value={value.observedAt} locale={locale} /> : copy.notReported}</Item>
      <Item label={copy.healthDetails.freshness}>{copy.freshness[value.freshness]}</Item>
      <Item label={copy.healthDetails.ageSeconds}>{value.ageMilliseconds === null ? copy.notReported
        : new Intl.NumberFormat(locale === 'sw' ? 'sw-TZ' : 'en-US').format(Math.floor(value.ageMilliseconds / 1000))}</Item>
    </dl>
  </div>;
}

/** Only fields admitted by the shared response parser reach this component. */
export function EngineeringHealthDetails({ health, locale, panel }: { panel: ReportPanel; health: EngineeringHealthReadResult; locale: 'en' | 'sw' }) {
  const copy = locale === 'sw' ? sw : en;
  const language = locale === 'sw' ? 'sw-TZ' : 'en-US';
  const number = (value: number | null) => value === null ? copy.notReported : new Intl.NumberFormat(language).format(value);
  const percent = (value: number | null) => value === null ? copy.notReported
    : new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 2 }).format(value / 100);
  const time = (value: string | null) => value === null ? copy.notReported : <Timestamp value={value} locale={locale} />;
  const boolean = (value: boolean | null) => value === null ? copy.notReported : value ? copy.healthDetails.yes : copy.healthDetails.no;
  const readiness = (value: boolean | null) => value === null ? copy.notReported
    : value ? copy.healthDetails.readiness.ready : copy.healthDetails.readiness.blocked;
  const containers = [['web', copy.webContainer, health.containers.web], ['mailWorker', copy.mailContainer, health.containers.mailWorker],
    ['documentWorker', copy.documentContainer, health.containers.documentWorker]] as const;
  const credentials = [[copy.webStorage, health.credentials.webStorage], [copy.documentStorage, health.credentials.documentWorkerStorage],
    [copy.mailProviderAccess, health.credentials.mailProvider]] as const;
  const schedules = [[copy.scannerSchedule, health.schedules.scannerRefresh], [copy.storageSchedule, health.schedules.storageRenewal]] as const;
  const providers = [[copy.mailProvider, health.providers.mail], [copy.storageProvider, health.providers.storage],
    [copy.suppression, health.suppression], [copy.archives, health.archives]] as const;
  const memory = resourceUsage(health, 'memory'), cpu = resourceUsage(health, 'cpu');
  function usage(used: number | null, capacity: number | null, host = false) {
    const share = memoryPercentage(used, capacity);
    return <div className='engineering-limit flex flex-wrap items-center gap-3 rounded-xl p-3'>
      <ResourceRing percentage={share} />
      <div><strong>{used === null ? copy.notReported : formatMemory(used, language)}</strong>
        {capacity !== null && capacity > 0 && ' / ' + formatMemory(capacity, language)}
        <p className='text-sm'>{share === null ? !host && (capacity === null || capacity <= 0) ? copy.dashboard.noLimit
          : copy.notReported : percent(share) + ' ' + (host ? copy.dashboard.capacity : copy.dashboard.ofLimit)}</p>
      </div>
    </div>;
  }
  return <>
    {panel === 'host' &&
      <section className='workspace-panel grid content-start gap-3' aria-labelledby='engineering-host-title'>
        <h2 className='sr-only' id='engineering-host-title'>{copy.appAndHost}</h2>
        <div className='grid gap-2'><h3>{copy.app}</h3><Observation value={health.app} locale={locale} copy={copy} />
          <dl><Item label={copy.healthDetails.readinessLabel}>{readiness(health.app.ready)}</Item></dl>
        </div>
        <div className='grid gap-2'><h3>{copy.healthDetails.hostResources}</h3><Observation value={health.hostResources} locale={locale} copy={copy} />
          {health.hostResources.freshness === 'current' && usage(health.hostResources.memoryUsedBytes, health.hostResources.memoryTotalBytes, true)}
          <dl className='grid gap-3 sm:grid-cols-2'>
            <Item label={copy.healthDetails.cpu}>{percent(health.hostResources.cpuPercent)}</Item>
            <Item label={copy.healthDetails.memoryUsed}>{number(health.hostResources.memoryUsedBytes)}</Item>
            <Item label={copy.healthDetails.memoryCapacity}>{number(health.hostResources.memoryTotalBytes)}</Item>
            <Item label={copy.healthDetails.diskFree}>{number(health.hostResources.diskFreeBytes)}</Item>
          </dl>
        </div>
      </section>}
    {(panel === 'containers' || containers.some(([key]) => key === panel)) &&
      <section className='workspace-panel grid content-start gap-3' aria-labelledby='engineering-containers-title'>
        <h2 className='sr-only' id='engineering-containers-title'>{copy.containers}</h2>
        <p className='workspace-muted text-sm'>{copy.healthDetails.cpuHelp}</p>
        {containers.filter(([key]) => panel === 'containers' || key === panel).map(([key, label, value]) =>
          <div key={label} className='grid gap-2' data-detail={key}>
          {panel === 'containers' && <h3>{label}</h3>}
          {value.freshness === 'current' && usage(value.resources.memoryUsedBytes, value.resources.memoryLimitBytes)}
          {panel !== 'containers' && <dl className='grid grid-cols-2 gap-3'>
            {[memory, cpu].map((report, index) => {
              const share = report.columns.find(row => row.id === key)?.share;
              return <Item key={index} label={index ? copy.dashboard.shareCpu : copy.dashboard.shareMemory}>
                {share == null ? copy.notReported : percent(share * 100)}</Item>;
            })}
          </dl>}
          <Observation value={value} locale={locale} copy={copy} missingLabel={copy.containerMissing} />
          <dl className='grid gap-3 sm:grid-cols-2'>
            <Item label={copy.healthDetails.state}>{value.state === null ? copy.notReported : copy.healthDetails.states[value.state]}</Item>
            <Item label={copy.healthDetails.containerCheck}>{value.health === null ? copy.notReported : copy.healthDetails.checks[value.health]}</Item>
            <Item label={copy.healthDetails.restarts}>{number(value.restartCount)}</Item>
            <Item label={copy.healthDetails.outOfMemory}>{boolean(value.outOfMemory)}</Item>
            <Item label={copy.healthDetails.cpu}>{percent(value.resources.cpuPercent)}</Item>
            <Item label={copy.healthDetails.memoryUsed}>{number(value.resources.memoryUsedBytes)}</Item>
            <Item label={copy.healthDetails.memoryLimit}>{number(value.resources.memoryLimitBytes)}</Item>
          </dl>
        </div>)}
      </section>}
    {panel === 'documents' && <section className='workspace-panel grid gap-3' aria-labelledby='engineering-documents-title'>
      <h2 className='sr-only' id='engineering-documents-title'>{copy.documents}</h2>
      <div className='grid gap-4 lg:grid-cols-2'>
        <div className='grid content-start gap-2'><h3>{copy.documentWorker}</h3>
          <Observation value={health.documentWorker} locale={locale} copy={copy} />
          <dl><Item label={copy.healthDetails.readinessLabel}>{readiness(health.documentWorker.ready)}</Item></dl>
        </div>
        <div className='grid content-start gap-2'><h3>{copy.scanner}</h3><Observation value={health.scanner} locale={locale} copy={copy} />
          <dl className='grid gap-3 sm:grid-cols-2'>
            <Item label={copy.healthDetails.inventoryMatches}>{boolean(health.scanner.inventoryMatches)}</Item>
            <Item label={copy.definitionsPublished}>{time(health.scanner.definitionsPublishedAt)}</Item>
            <Item label={copy.definitionsVerified}>{time(health.scanner.definitionsVerifiedAt)}</Item>
            <Item label={copy.definitionsExpire}>{time(health.scanner.definitionsExpireAt)}</Item>
          </dl>
        </div>
      </div>
    </section>}
    {panel === 'credentials' && <section className='workspace-panel grid gap-3' aria-labelledby='engineering-credentials-title'>
      <h2 className='sr-only' id='engineering-credentials-title'>{copy.credentials}</h2><p className='workspace-muted'>{copy.credentialHelp}</p>
      <p className='workspace-muted text-sm'>{copy.healthDetails.credentialEvidence}</p>
      <div className='grid gap-4 lg:grid-cols-3'>
        {credentials.map(([label, value]) => <div className='grid content-start gap-2' key={label}>
          <h3>{label}</h3><Observation value={value} locale={locale} copy={copy} />
          <dl className='grid gap-2'><Item label={copy.lastVerified}>{time(value.lastVerifiedAt)}</Item>
            <Item label={copy.expiresAt}>{time(value.expiresAt)}</Item></dl>
        </div>)}
      </div>
    </section>}
    {panel === 'schedules' && <section className='workspace-panel grid gap-3' aria-labelledby='engineering-schedules-title'>
      <h2 className='sr-only' id='engineering-schedules-title'>{copy.schedules}</h2>
      <div className='grid gap-4 lg:grid-cols-2'>
        {schedules.map(([label, value]) => <div className='grid content-start gap-2' key={label}>
          <h3>{label}</h3><Observation value={value} locale={locale} copy={copy} />
          <dl className='grid gap-3 sm:grid-cols-2'>
            <Item label={copy.scheduleEnabled}>{boolean(value.enabled)}</Item>
            <Item label={copy.healthDetails.scheduleActive}>{boolean(value.active)}</Item>
            <Item label={copy.lastTriggered}>{time(value.lastTriggeredAt)}</Item>
            <Item label={copy.lastFinished}>{time(value.lastFinishedAt)}</Item>
            <Item label={copy.lastResult}>{value.lastResult === null ? copy.notReported : copy.healthDetails.results[value.lastResult]}</Item>
            <Item label={copy.nextRun}>{time(value.nextRunAt)}</Item>
          </dl>
        </div>)}
      </div>
    </section>}
    {panel === 'providers' && <section className='workspace-panel grid gap-3' aria-labelledby='engineering-providers-title'>
      <h2 className='sr-only' id='engineering-providers-title'>{copy.providersAndArchives}</h2>
      <div className='grid gap-4 sm:grid-cols-2'>
        {providers.map(([label, value]) => <div className='grid content-start gap-2' key={label}>
          <h3>{label}</h3><Observation value={value} locale={locale} copy={copy} />
          <dl><Item label={copy.healthDetails.readinessLabel}>{value.readiness === null ? copy.notReported
            : copy.healthDetails.readiness[value.readiness]}</Item></dl>
        </div>)}
      </div>
    </section>}
  </>;
}

import { useRef, useState, type ReactNode } from 'react';
import { Timestamp } from '@/components/formatting/timestamp';
import { Boxes, ChevronRight, Cpu, HardDrive, MemoryStick } from 'lucide-react';
import type { EngineeringHealthReadResult } from '@/server/engineering-settings/health-contracts';
import type en from '../../../message-catalogs/engineering-settings/en.json';
import { formatMemory, resourceUsage, type Metric, type Service } from './resource-usage';
import { ResourceRing, ServerColumn, ShareRing } from './resource-charts';

export type ReportPanel = Service | 'containers' | 'host' | 'documents' | 'credentials' | 'providers' | 'schedules';

export function ResourceDashboard({ health, locale, copy, open, metric, setMetric }: {
  metric: Metric; setMetric: (metric: Metric) => void;
  health: EngineeringHealthReadResult; locale: string; copy: typeof en;
  open: (panel: ReportPanel, opener: HTMLElement) => void;
}) {
  const [active, setActive] = useState<Service | null>(null);
  const openers = useRef<Partial<Record<Service, HTMLButtonElement | null>>>({});
  const d = copy.dashboard;
  const { columns, ranked, total, running, hostCpu, hostMemory, diskFree } = resourceUsage(health, metric);
  const host = health.hostResources;
  const short = { web: copy.webContainer, documentWorker: d.shortDocument, mailWorker: d.shortMail };
  const names = { web: copy.webContainer, documentWorker: copy.documentContainer, mailWorker: copy.mailContainer };
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const pct = (value: number) => percent.format(value / 100);
  const bytes = (value: number) => formatMemory(value, locale);
  const format = metric === 'memory' ? bytes : pct;
  const selected = columns.find(item => item.id === active);
  const share = selected?.share;
  const leader = ranked[0].share && ranked[0].value !== ranked[1].value ? ranked[0] : null;
  const earliest = columns.map(row => row.container.observedAt).filter((at): at is string => !!at).sort()[0];
  const oldHost = host.freshness === 'stale' ? d.stale : d.noReport;
  function interactions(id: Service) {
    return { onPointerEnter: () => setActive(id), onPointerLeave: () => setActive(null),
      onFocus: () => setActive(id), onBlur: () => setActive(null),
      'data-service': id, 'data-highlighted': active === id, 'aria-haspopup': 'dialog' as const };
  }
  function stat(key: 'running' | 'hostCpu' | 'hostMemory' | 'freeDisk', Icon: typeof Cpu, main: ReactNode,
    percentage?: number | null, sub?: string) {
    const panel = key === 'running' ? 'containers' : 'host';
    return <button type='button' data-stat={key} aria-haspopup='dialog' onClick={event => open(panel, event.currentTarget)}>
      <span className='engineering-dial'>
        {percentage !== undefined && <ResourceRing percentage={percentage} />}
        <Icon size={19} aria-hidden='true'/>
      </span>
      <span className='grid min-w-0 text-left'><span>{d[key]}</span><strong>{main}</strong>
        {sub && <span>{sub}</span>}</span>
    </button>;
  }
  return <>
    <div className='engineering-metrics'>
      {stat('running', Boxes, running === null ? d.partialReadings : running + ' / ' + columns.length,
        running === null ? null : running / columns.length * 100)}
      {stat('hostMemory', MemoryStick, hostMemory === null ? oldHost : pct(hostMemory), hostMemory,
        hostMemory === null ? undefined : bytes(host.memoryUsedBytes!) + ' / ' + bytes(host.memoryTotalBytes!))}
      {stat('hostCpu', Cpu, hostCpu === null ? oldHost : pct(hostCpu), hostCpu)}
      {stat('freeDisk', HardDrive, diskFree === null ? oldHost : bytes(diskFree))}
    </div>
    <div className='engineering-visuals'>
      <section className='engineering-racks' aria-labelledby='engineering-usage'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <h2 id='engineering-usage'>{d.usage}</h2>
          <div className='engineering-metric-switch' role='group' aria-labelledby='engineering-usage'>
            {(['memory', 'cpu'] as const).map(key => <button key={key} type='button' aria-pressed={metric === key}
              data-metric={key} onClick={() => { setMetric(key); setActive(null); }}>{d[key]}</button>)}
          </div>
        </div>
        <div className='engineering-towers'>
          {columns.map(item => <button key={item.id} type='button' {...interactions(item.id)} data-tower={item.id}
            onClick={event => open(item.id, event.currentTarget)}>
            <ServerColumn item={item} />
            <strong>{item.value === null ? item.container.freshness === 'stale' ? d.stale : d.noReport : format(item.value)}</strong>
            <span>{short[item.id]}</span>
            {item.current && (item.container.state !== 'running' || item.container.health === 'unhealthy') &&
              <span className='font-semibold text-amber-200'>{item.container.health === 'unhealthy' ? d.checkFailed :
                item.container.state && copy.healthDetails.states[item.container.state]}</span>}
          </button>)}
        </div>
        <p>{metric === 'memory' ? d.memoryScale : d.cpuScale}</p>
      </section>
      <section className='engineering-comparison' aria-labelledby='engineering-ranking'>
        <h2 id='engineering-ranking' aria-live='polite'>{metric === 'memory' ? d.ranking : d.cpuRanking}</h2>
        <div className='engineering-breakdown'>
          <div className='engineering-share'>
            <div className='engineering-donut'>
              <ShareRing items={columns} active={active} onHighlight={setActive}
                onSelect={id => { const button = openers.current[id]; if (button) open(id, button); }}/>
              <div><strong data-engineering-share=''>{share != null ? percent.format(share) : total === null ? '—' : format(total)}</strong>
                <span>{share != null && selected ? short[selected.id] : d.total}</span></div>
            </div>
            <span>{total ? d.share : d.noShare}</span>
          </div>
          <div className='engineering-ranking'>
            {ranked.map(({ id, container, current, value, share, limitPercent }) => {
              const state = current && container.state ? copy.healthDetails.states[container.state]
                : container.freshness === 'stale' ? d.stale : d.noReport;
              const failed = current && container.health === 'unhealthy';
              return <button type='button' key={id} {...interactions(id)} data-ranking={id}
                ref={node => { openers.current[id] = node; }} onClick={event => open(id, event.currentTarget)}>
                <span className='flex flex-wrap items-baseline justify-between gap-x-2'>
                  <strong>{names[id]}</strong><b>{value === null ? d.noReport : format(value)}</b>
                </span>
                <span className='engineering-bar' aria-hidden='true'>{share !== null &&
                  <span style={{ transform: 'scaleX(' + share + ')' }}/>}</span>
                <span className='flex flex-wrap items-center justify-between gap-x-2'>
                  <span data-alert={failed || current && container.state !== 'running'}>{state}{failed && ' · ' + d.checkFailed}</span>
                  {share !== null && <span>{d.shareLabel} {percent.format(share)}</span>}
                </span>
                {metric === 'memory' && value !== null && <span className='sr-only'>
                  {limitPercent === null ? d.noLimit : pct(limitPercent) + ' ' + d.ofLimit}</span>}
                <ChevronRight aria-hidden='true' size={16}/>
              </button>;
            })}
          </div>
        </div>
        <p className='flex flex-wrap justify-between gap-x-2'>
          {leader && <strong>{d.top} · {names[leader.id]} ({percent.format(leader.share!)})</strong>}
          {earliest && <span>{d.observed} <Timestamp value={earliest} locale={locale}/></span>}
        </p>
      </section>
    </div>
  </>;
}

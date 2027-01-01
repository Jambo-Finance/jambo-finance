import { useId } from 'react';
import { FileScan, Globe, Mail } from 'lucide-react';
import type { resourceUsage, Service } from './resource-usage';

type Column = ReturnType<typeof resourceUsage>['columns'][number];

// Fixed service colours link the rack, share and sorted comparisons.
const palette = {
  web: ['#ece3ff', '#b791ff', '#9258fc', '#5021bb', '#281665'],
  documentWorker: ['#dafff4', '#54eacc', '#22bda6', '#057d84', '#08415b'],
  mailWorker: ['#fff3d4', '#ffd488', '#ffab4e', '#ca572e', '#783054'],
};
const icons = { web: Globe, documentWorker: FileScan, mailWorker: Mail };

export function ResourceRing({ percentage }: { percentage: number | null }) {
  return <svg viewBox='0 0 64 64' aria-hidden='true' className='engineering-ring'>
    <circle cx='32' cy='32' r='25' fill='none' stroke='var(--border)' strokeWidth='7' />
    {percentage !== null && <circle cx='32' cy='32' r='25' fill='none' stroke='currentColor' strokeWidth='7'
      pathLength='100' strokeDasharray={`${percentage} 100`} transform='rotate(-90 32 32)' />}
    <circle cx='32' cy='32' r='31' fill='none' stroke='currentColor' strokeOpacity='.6' strokeWidth='1.7'
      pathLength='100' strokeDasharray='.35 2.15' />
  </svg>;
}

/** Orthographic projection. All three bases sit on the same horizontal plane.
 * Only the height between the base and cap encodes a reading. */
export function ServerColumn({ item }: { item: Column }) {
  const id = useId(), Icon = icons[item.id];
  const [light, top, face, side, dark] = palette[item.id];
  const height = 109 * (item.fraction ?? 0);
  const diamond = 'M 0 -22 L 48 0 L 0 22 L -48 0 Z';
  const paint = (name: string) => `url(#${id}-${name})`;
  return <svg className='engineering-column' aria-hidden='true' viewBox='0 0 160 188'>
    <defs>
      <linearGradient id={id + '-left'} x2='1' y2='.45'>
        <stop stopColor={side}/><stop offset='.45' stopColor={face}/><stop offset='1' stopColor={top}/>
      </linearGradient>
      <linearGradient id={id + '-right'} x2='1' y2='.7'>
        <stop stopColor={side}/><stop offset='.78' stopColor={dark}/><stop offset='1' stopColor={side}/>
      </linearGradient>
      <linearGradient id={id + '-lid'} x1='0' y1='.2' x2='.8' y2='1'>
        <stop stopColor={light}/><stop offset='.5' stopColor={top}/><stop offset='1' stopColor={face}/>
      </linearGradient>
      <radialGradient id={id + '-pool'}><stop stopColor={top} stopOpacity='.75'/><stop offset='1' stopColor={face} stopOpacity='0'/></radialGradient>
    </defs>
    <g transform='translate(80 145)'>
      {!!height && <ellipse rx='80' ry='42' cy='6' fill={paint('pool')}/>}
      <path transform='translate(0 9) scale(1.24)' d={diamond} fill='#15122e' stroke='#696084' />
      <path transform='translate(0 5) scale(1.24)' d={diamond} fill='#292440' stroke='#9e9abc' strokeOpacity='.65'/>
      <path transform='translate(0 4) scale(1.09)' d={diamond} fill='#17172d' stroke={height ? top : '#696084'} strokeWidth='1.5'/>
      {height ? <g>
        <path d={`M-48 0l48 22v-${height}l-48 -22Z`} fill={paint('left')}/>
        <path d={`M48 0l-48 22v-${height}l48 -22Z`} fill={paint('right')}/>
        {Array.from({ length: Math.floor(height / 13) }, (_, index) =>
          <g key={index} transform={`translate(0 ${-13 * index})`}>
            <path d='M-48 -1L0 21L48 -1' fill='none' stroke={dark} strokeWidth='2.8' strokeOpacity='.7'/>
            <path d='M-48 0L0 22L48 0' fill='none' stroke={light} strokeOpacity='.7'/>
            <path d='M-42 -6l17 7.8' stroke={dark} strokeWidth='4' strokeDasharray='1.4 1.6' opacity='.65'/>
            <path d='M8 12l14 -6.4' stroke={light} strokeWidth='1.6' strokeLinecap='round'/>
            <circle cx='39' cy='-2' r='1.45' fill={light}/>
          </g>)}
        <path d={`M0 22v-${height} M-48 0v-${height} M48 0v-${height}`} stroke={light} opacity='.55'/>
        <g transform={`translate(0 ${-height})`}>
          <path d={diamond} fill={paint('lid')} stroke={light} strokeWidth='1.6' strokeLinejoin='round'/>
          <path transform='scale(.81)' d={diamond} fill='none' stroke={light} opacity='.68'/>
          <g transform='scale(1 .52) rotate(-40) translate(-14 -14)'>
            <Icon size={28} color={dark} strokeWidth={2.1}/>
          </g>
        </g>
      </g> : <text y='8' textAnchor='middle' fill='#eee9ff'>{item.fraction === null ? '—' : '0'}</text>}
    </g>
  </svg>;
}

function point(angle: number, radius: number) {
  return [100 + Math.sin(angle) * radius, 100 - Math.cos(angle) * radius].join(' ');
}

// Closed annular sectors give each visible slice its exact pointer hit area.
// The matching native buttons provide the same action by keyboard or touch.
function sector(from: number, to: number) {
  const large = Number(to - from > Math.PI);
  return `M${point(from, 89)} A89 89 0 ${large} 1 ${point(to, 89)}
    L${point(to, 63)} A63 63 0 ${large} 0 ${point(from, 63)} Z`;
}

export function ShareRing({ items, active, onHighlight, onSelect }: {
  items: Column[]; active: Service | null; onHighlight: (id: Service | null) => void;
  onSelect: (id: Service) => void;
}) {
  const id = useId();
  return <svg aria-hidden='true' viewBox='0 0 200 200' className='engineering-share-ring'
    onPointerLeave={() => onHighlight(null)}>
    <circle cx='100' cy='100' r='76' fill='none' stroke='var(--border)' strokeWidth='22'/>
    {items.map((item, index) => {
      if (!item.share) return null;
      const from = items.slice(0, index).reduce((angle, row) => angle + (row.share ?? 0) * Math.PI * 2, 0);
      const to = from + Math.PI * 2 * Math.min(.999999, item.share);
      const [, top, face, side] = palette[item.id];
      return <g key={item.id} data-service={item.id} data-highlighted={active === item.id}>
        <linearGradient id={id + item.id} x1='.1' x2='.9' y1='0' y2='1'>
          <stop stopColor={top}/><stop offset='.58' stopColor={face}/><stop offset='1' stopColor={side}/>
        </linearGradient>
        <path d={sector(from, to)} fill={`url(#${id + item.id})`} stroke='var(--muted)' strokeWidth='2'
          onPointerEnter={() => onHighlight(item.id)}
          onClick={() => onSelect(item.id)} />
      </g>;
    })}
  </svg>;
}

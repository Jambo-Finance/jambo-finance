import type { ReactNode } from 'react';
import { Skeleton } from '@/components/feedback/skeleton';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { dashboardLabels } from '../client-dashboard/labels';
import { generalSupportLabels } from './labels';
import './support.css';

export function CustomerSupportLayout({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <div className='customer-support-layout'>
    <Link href='/dashboard' className='account-back-link' prefetch={false}>
      {dashboardLabels[locale].navigation.backToDashboard}
    </Link>
    {children}
  </div>;
}

export function CustomerSupportHeading({ locale, ticket }: { locale: Locale; ticket: boolean }) {
  const labels = generalSupportLabels[locale];
  return <header className='support-heading'><h1>{labels.title}</h1>
    {ticket ? <Link className='support-back' href='/account/support' prefetch={false}>{labels.back}</Link> : <p>{labels.intro}</p>}
  </header>;
}

export function CustomerSupportHistorySkeleton({ staff = false }: { staff?: boolean } = {}) {
  return <div className='support-ticket-link pointer-events-none' aria-hidden='true'>
    <div><Skeleton className='h-6 w-3/5' /></div>
    <Skeleton className='support-status h-7 w-16 bg-border' />
    {staff && <><Skeleton className='h-6 w-36' /><Skeleton className='h-6 w-32' /></>}
    <Skeleton className='h-6 w-32' />
  </div>;
}

export function GeneralSupportBodySkeleton({ locale, ticket, mode = 'requester' }: {
  locale: Locale; ticket: boolean; mode?: 'requester' | 'staff';
}) {
  const labels = generalSupportLabels[locale];
  if (mode === 'staff') {
    const queue = <div className='support-list-section support-case-queue' data-detail={ticket || undefined}>
      <h2>{labels.inbox}</h2>
      <div className='support-queue-filters'>
        {[0, 1, 2, 3, 4].map(row => <Skeleton key={row} className='h-11 w-24 rounded-lg' />)}
      </div>
      <CustomerSupportHistorySkeleton staff />
    </div>;
    return <div aria-hidden='true' className={ticket ? 'support-case-desk' : undefined}>{ticket ? <>
      {queue}
      <div className='support-detail'>
        <div className='support-ticket-heading'>
          <Skeleton className='h-8 w-3/5' /><Skeleton className='support-status h-7 w-16 bg-border' />
          <div className='support-facts'>
            {[0, 1, 2, 3].map(row => <Skeleton key={row} className={`h-10 w-24 ${row < 2 ? 'support-ticket-timestamp' : ''}`} />)}
          </div>
        </div>
        <div className='support-detail-grid'>
          <div className='support-ticket-actions'><Skeleton className='h-11 w-36 rounded-lg' /></div>
          <div className='support-conversation'>
            <div className='support-message grid gap-3'><Skeleton className='h-5 w-1/3' /><Skeleton className='h-6 w-3/4' /></div>
            <div className='support-compose'><Skeleton className='h-12 rounded-lg' /><Skeleton className='h-11 w-28 rounded-lg' /></div>
          </div>
        </div>
      </div>
    </> : <><div className='support-toolbar'><Skeleton className='h-11 w-24 rounded-lg' /></div>{queue}</>}</div>;
  }
  return <div aria-hidden='true'>
    <div className='support-toolbar'><Skeleton className='h-11 w-28 rounded-lg' /></div>
    {ticket ? <div className='support-detail'>
      <div className='support-ticket-heading'>
        <Skeleton className='h-8 w-3/5' />
        <Skeleton className='support-status h-7 w-16 bg-border' />
        <div className='support-facts'>
          {Array.from({ length: 2 }, (_, index) => <Skeleton key={index} className='h-12 w-24' />)}
        </div>
      </div>
      <div className='support-detail-grid'>
        <div className='support-conversation'>
          <div className='support-message grid gap-3'>
            <Skeleton className='h-5 w-1/3' />
            <Skeleton className='h-6 w-3/4' />
          </div>
          <div className='support-compose'>
            <Skeleton className='h-36 rounded-lg' />
            <Skeleton className='h-11 w-32 rounded-lg' />
          </div>
        </div>
      </div>
    </div> : <>
      <div className='support-compose'>
        <h2>{labels.newRequest}</h2>
        <div className='grid gap-4'>
          <div className='grid gap-2'>
            <Skeleton className='h-6 w-20' />
            <Skeleton className='h-12 rounded-lg' />
          </div>
          <div className='grid gap-2'>
            <Skeleton className='h-6 w-24' />
            <Skeleton className='h-36 rounded-lg' />
          </div>
          <Skeleton className='h-6 w-3/4' />
          <Skeleton className='h-6 w-2/3' />
          <Skeleton className='h-11 w-36 rounded-lg' />
        </div>
      </div>
      <div className='support-list-section'>
        <h2>{labels.history}</h2>
        <CustomerSupportHistorySkeleton />
      </div>
    </>}
  </div>;
}

export function CustomerSupportSkeleton({ locale, ticket = false }: { locale: Locale; ticket?: boolean }) {
  return <CustomerSupportLayout locale={locale}>
    <section className='general-support' aria-busy='true'>
      <CustomerSupportHeading locale={locale} ticket={ticket} />
      <GeneralSupportBodySkeleton locale={locale} ticket={ticket} />
    </section>
  </CustomerSupportLayout>;
}

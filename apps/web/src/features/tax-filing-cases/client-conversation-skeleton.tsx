import { Link } from '@/localization/navigation';
import { Button } from '@/components/controls/button';
import type { ReactNode } from 'react';
import type { Locale } from '@/localization/routing';
import { dashboardLabels } from '../client-dashboard/labels';
import { clientConversationLabels, type ClientConversationLabels } from './client-conversation-labels';
import './client-conversation.css';

export function ClientConversationBack({ locale, blocked = false }: {
  locale: Locale;
  blocked?: boolean;
}) {
  return <Button asChild variant='secondary' className='client-conversation-back'>
    <Link href='/dashboard' aria-disabled={blocked || undefined} prefetch={false}
      onClick={event => { if (blocked) event.preventDefault(); }}>
      {dashboardLabels[locale].navigation.backToDashboard}
    </Link>
  </Button>;
}

export function ClientConversationBodySkeleton({ labels }: { labels: ClientConversationLabels }) {
  return <div className='client-conversation-private' aria-hidden='true'>
    <div className='client-conversation-thread support-glass support-glass-reading'>
      <div className='client-conversation-header'>
        <p className='client-conversation-title'>{labels.title}</p>
        <span className='h-5 w-36 rounded-md bg-border' />
      </div>
      <div className='client-conversation-message grid gap-2.5'>
        <span className='h-5 w-1/3 rounded-md bg-border' />
        <span className='h-7 w-3/4 rounded-md bg-border' />
      </div>
      <div className='client-conversation-composer'>
        <span className='h-5 w-20 rounded-md bg-border' />
        <span className='h-12 w-full rounded-lg bg-border' />
        <span className='h-5 w-2/3 rounded-md bg-border' />
        <span className='h-11 w-32 rounded-lg bg-border max-[35rem]:w-full' />
      </div>
    </div>
  </div>;
}

export function ClientConversationSkeleton({ locale, lock }: { locale: Locale; lock: ReactNode }) {
  const labels = clientConversationLabels[locale];
  return <section className='client-conversation' aria-busy='true'>
    <div className='client-conversation-actions'>
      <ClientConversationBack locale={locale} />
      {lock}
      <span className='size-11 rounded-lg bg-border' aria-hidden='true' />
    </div>
    <h1 className='sr-only'>{labels.title}</h1>
    <ClientConversationBodySkeleton labels={labels} />
  </section>;
}

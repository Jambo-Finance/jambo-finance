import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { dashboardLabels } from '../client-dashboard/labels';
import { clientConversationLabels, type ClientConversationLabels } from './client-conversation-labels';
import './client-conversation.css';

export function ClientConversationHeading({ locale, labels, blocked = false }: {
  locale: Locale;
  labels: ClientConversationLabels;
  blocked?: boolean;
}) {
  return <>
    <Link href='/dashboard' className='account-back-link' aria-disabled={blocked || undefined} prefetch={false}
      onClick={event => { if (blocked) event.preventDefault(); }}>
      {dashboardLabels[locale].navigation.backToDashboard}
    </Link>
    <header className='account-heading'><h1>{labels.title}</h1><p>{labels.description}</p></header>
  </>;
}

export function ClientConversationBodySkeleton({ labels }: { labels: ClientConversationLabels }) {
  return <div className='client-conversation-private' aria-hidden='true'>
    <div className='client-conversation-summary'>
      <dl>{[labels.taxYear, labels.caseReference, labels.status].map(label => <div key={label}>
        <dt>{label}</dt><dd className='h-lh w-16 rounded-md bg-border' />
      </div>)}</dl>
      <span className='h-11 w-28 rounded-lg bg-border max-[35rem]:w-full' />
    </div>
    <div className='client-conversation-thread account-sheet'>
      <h2>{labels.messages}</h2>
      <div className='client-conversation-message grid gap-2.5'>
        <span className='h-5 w-1/3 rounded-md bg-border' />
        <span className='h-7 w-3/4 rounded-md bg-border' />
      </div>
      <div className='client-conversation-composer'>
        <span className='h-5 w-20 rounded-md bg-border' />
        <span className='h-28 w-full rounded-lg bg-border' />
        <span className='h-5 w-2/3 rounded-md bg-border' />
        <span className='h-11 w-32 rounded-lg bg-border max-[35rem]:w-full' />
      </div>
    </div>
  </div>;
}

export function ClientConversationSkeleton({ locale }: { locale: Locale }) {
  const labels = clientConversationLabels[locale];
  return <section className='client-conversation' aria-busy='true'>
    <ClientConversationHeading locale={locale} labels={labels} />
    <ClientConversationBodySkeleton labels={labels} />
  </section>;
}

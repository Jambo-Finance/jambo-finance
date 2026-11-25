import { Skeleton } from '@/components/feedback/skeleton';
import { GeneralSupportBodySkeleton } from '@/features/general-support/customer-support-skeleton';
import { generalSupportLabels } from '@/features/general-support/labels';
import { CaseConversationInboxSkeleton } from '@/features/tax-filing-cases/conversation-inbox-skeleton';
import { conversationLabels } from '@/features/tax-filing-cases/conversation-labels';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import type { Locale } from '@/localization/routing';
import { WorkspaceAccountSkeleton } from './account-skeleton';
import type { WorkspaceLabels } from './labels';
import { WorkRowsSkeleton } from './work';
import { WorkspaceOverviewSurface } from './overview-surface';
import { IntakeSubmissionPending } from './intake-submissions';

export function workspacePageTitle(pathname: string, labels: WorkspaceLabels) {
  return pathname === '/staff/work' ? labels.work.activeQueue
    : /^\/staff\/work\/intake\/[^/]+\/spouse-permission$/.test(pathname) ? labels.intakeSpousePermissions.title
    : pathname === '/staff/work/intake' ? labels.intakeSubmissions.title
    : pathname.startsWith('/staff/work/intake/') ? labels.intakeSubmissions.detailTitle
    : pathname === '/staff/work/preparation' ? labels.preparation.title
    : pathname === '/staff/administration/members' ? labels.members.title
    : pathname === '/staff/administration/invitations' ? labels.invitations.title
    : pathname === '/staff/administration/case-email' ? labels.caseEmail.title
    : pathname === '/staff/administration/removal-requests' ? labels.removal.title : labels.title;
}

export function WorkspacePageSkeleton({ pathname, labels, locale }: {
  pathname: string;
  labels: WorkspaceLabels;
  locale: Locale;
}) {
  if (pathname === '/staff/account') return <WorkspaceAccountSkeleton labels={labels} />;
  if (pathname === '/staff/administration/case-email') return <CaseEmailSkeleton labels={labels} />;
  if (pathname === '/staff/work/intake' || pathname.startsWith('/staff/work/intake/')) {
    const detail = pathname !== '/staff/work/intake';
    const permission = /^\/staff\/work\/intake\/[^/]+\/spouse-permission$/.test(pathname);
    return <section className='workspace-work' aria-busy='true' data-staff-workspace-pending=''>
      <header className='workspace-work-heading'><h1>{permission ? labels.intakeSpousePermissions.title : detail ? labels.intakeSubmissions.detailTitle : labels.intakeSubmissions.title}</h1></header>
      <IntakeSubmissionPending detail={detail} />
    </section>;
  }
  if (pathname === '/staff/work/conversations' || pathname.startsWith('/staff/work/conversations/')) {
    return <CaseConversationInboxSkeleton labels={conversationLabels[locale]} listLabels={conversationListLabels[locale]}
      thread={pathname !== '/staff/work/conversations'} />;
  }
  if (pathname === '/staff/work/general-support' || pathname.startsWith('/staff/work/general-support/')) {
    const ticket = pathname !== '/staff/work/general-support';
    const support = generalSupportLabels[locale];
    return <section className='general-support' data-general-support-mode='staff' aria-busy='true' data-staff-workspace-pending=''>
      <header className={ticket ? 'support-heading support-staff-heading' : 'support-heading'}><h1>{support.title}</h1>
        {ticket && <div className='support-staff-heading-actions' aria-hidden='true'>
          <span className='support-back'><Skeleton className='h-4 w-24' /></span><Skeleton className='h-11 w-20 rounded-lg' />
        </div>}
      </header>
      <div className='support-body-pending'><GeneralSupportBodySkeleton locale={locale} ticket={ticket} mode='staff' /></div>
    </section>;
  }
  if (pathname === '/staff/work') return <section className='workspace-work' aria-busy='true' data-staff-workspace-pending=''>
    <header className='workspace-work-heading'><h1>{labels.work.activeQueue}</h1></header>
    <div className='workspace-work-domain'><WorkRowsSkeleton /><WorkRowsSkeleton /></div>
  </section>;
  if (pathname === '/staff') return <WorkspaceOverviewSurface title={labels.nav.overview} busy
    role={<Skeleton className="inline-block h-3 w-16" />}
    summary={[0, 1, 2].map(item => <div key={item} className="workspace-summary-item">
        <Skeleton className="h-4 w-32" /><Skeleton className="h-9 w-10" />
      </div>)}
    actions={<section className="workspace-ledger"><h2>{labels.overview.nextActions}</h2>
        {[0, 1, 2].map(item => <div key={item} className="workspace-task">
          <Skeleton className="h-4 w-32" /><Skeleton className="h-11 w-24" />
        </div>)}
      </section>}
    account={<section className="workspace-overview-account"><h2>{labels.account.title}</h2>
        <div className="grid gap-4"><Skeleton className="h-5 w-36" /><Skeleton className="h-5 w-24" /></div>
      </section>} />;

  return <section className="workspace-panel" aria-busy="true" data-staff-workspace-pending="">
    <h1>{workspacePageTitle(pathname, labels)}</h1>
    {[0, 1, 2].map(item => <div key={item} className="workspace-task">
      <Skeleton className="h-5 w-40" /><Skeleton className="h-11 w-24" />
    </div>)}
  </section>;
}

export function CaseEmailSkeleton({ labels }: { labels: WorkspaceLabels }) {
  return <section className='grid min-w-0 gap-3' aria-busy='true' data-staff-workspace-pending=''>
    <header className='workspace-panel'><h1>{labels.caseEmail.title}</h1><p className='workspace-muted'>{labels.caseEmail.description}</p></header>
    <div className='workspace-panel grid gap-3'><Skeleton className='h-11 w-48 max-w-full' /><Skeleton className='h-5 w-40' /></div>
    <div className='grid min-w-0 gap-3 lg:grid-cols-2 2xl:grid-cols-3'>
      {[0, 1, 2].map(id => <div className='workspace-panel grid gap-3' key={id}>
        <Skeleton className='h-6 w-36' /><Skeleton className='h-4 w-40' /><Skeleton className='h-20 w-full' />
      </div>)}
    </div>
  </section>;
}

import { Skeleton } from '@/components/feedback/skeleton';
import './dashboard.css';

/** The same data-free surface covers Staff admission and the first report.
 * Keep it in the normal flow so returning at scroll depth doesn't jump. */
export function EngineeringDashboardSkeleton({ title }: { title: string }) {
  return <section className="engineering-dashboard grid min-w-0 gap-4" data-engineering-skeleton=""
    data-staff-resource-pending="" data-staff-workspace-pending="" aria-busy="true" aria-label={title}>
    <header className="engineering-header">
      <h1>{title}</h1>
      <p className="workspace-muted" aria-hidden="true"><Skeleton className="mt-1 h-3.5 w-4/5" /></p>
      <Skeleton className="engineering-refresh-placeholder h-11 w-36 rounded-lg" />
    </header>
    <div className="engineering-metrics" aria-hidden="true">
      {[0, 1, 2, 3].map(id => <div key={id}>
        <span className="engineering-dial engineering-empty-ring" />
        <div className="grid min-w-0 flex-1 gap-2"><Skeleton className="h-3 w-24" /><Skeleton className="h-5 w-16" /></div>
      </div>)}
    </div>
    <div className="engineering-visuals" aria-hidden="true">
      <div className="engineering-racks">
        <div className="flex items-center justify-between gap-2"><Skeleton className="h-4 w-32" /><Skeleton className="h-12 w-32 rounded-xl" /></div>
        <div className="engineering-towers">
          {[0, 1, 2].map(id => <div key={id} className="grid justify-items-center">
            <div className="engineering-column aspect-[160/188]" />
            <Skeleton className="mt-1 h-4 w-2/3" /><Skeleton className="my-2 h-3 w-1/2" />
          </div>)}
        </div>
        <Skeleton className="h-3.5 w-4/5" />
      </div>
      <div className="engineering-comparison">
        <Skeleton className="my-1 h-4 w-44" />
        <div className="engineering-breakdown">
          <div className="engineering-share"><div className="engineering-donut aspect-square">
            <span className="engineering-empty-ring absolute inset-[6%]" />
          </div><Skeleton className="mx-auto my-1 h-3 w-3/4" /></div>
          <div className="engineering-ranking">{[0, 1, 2].map(id => <div key={id} className="grid content-center gap-2 px-2">
            <Skeleton className="h-4 w-3/5" /><Skeleton className="h-2 w-full" /><Skeleton className="h-3 w-2/5" />
          </div>)}</div>
        </div>
        <Skeleton className="h-3.5 w-2/3" />
      </div>
    </div>
    <div className="grid min-w-0 gap-2" aria-hidden="true">
      <Skeleton className="my-1 h-[1.09375rem] w-24" />
      <div className="engineering-services">{[0, 1, 2, 3, 4, 5].map(id => <div key={id}>
        <Skeleton className="size-5 shrink-0" />
        <div className="grid flex-1 gap-2"><Skeleton className="h-4 w-32" /><Skeleton className="h-3 w-24" /></div>
      </div>)}</div>
    </div>
  </section>;
}

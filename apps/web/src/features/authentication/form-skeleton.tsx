import { Skeleton } from '@/components/feedback/skeleton';

export function AuthenticationFormSkeleton({ showHeading = true, fields = 2, status }: {
  showHeading?: boolean;
  fields?: 1 | 2 | 4;
  status?: string;
} = {}) {
  return <div data-authentication-skeleton="">
    {status && <p className="sr-only" role="status">{status}</p>}
    <div className="authentication-form" aria-hidden="true" aria-busy="true">
      {showHeading && <div className="grid gap-3">
        <Skeleton className="h-9 w-2/5" />
        <Skeleton className="h-5 w-4/5" />
      </div>}
      <div className={fields === 4 ? 'authentication-fields' : 'authentication-form'}>
        {Array.from({ length: fields }, (_, field) => <div className="authentication-field" key={field}>
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-13.5 w-full" />
        </div>)}
      </div>
      <Skeleton className="h-13.5 w-full" />
    </div>
  </div>;
}

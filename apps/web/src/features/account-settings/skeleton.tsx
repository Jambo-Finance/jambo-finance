import { Skeleton } from '@/components/feedback/skeleton';
import './settings.css';

export function AccountSettingsSkeleton({ clientActions = false }: { clientActions?: boolean }) {
  const rowActions = clientActions ? [true, false, true, true] : [true, false, false];
  return <>
    <div className='account-settings-section' aria-hidden='true'>
      <Skeleton className='h-8 w-28' />
      <div className='account-identity'>
        {[0, 1].map(row => <div key={row}>
          <Skeleton className='h-5 w-24' />
          <Skeleton className='h-6 w-2/3' />
        </div>)}
      </div>
      <p className='account-settings-note'><Skeleton className='h-6 w-4/5' /></p>
    </div>
    <div className='account-settings-section' aria-hidden='true'>
      <Skeleton className='h-8 w-28' />
      {rowActions.map((hasAction, row) => <div key={row} className='account-security-row'>
        <div className='grid gap-2'>
          <Skeleton className='h-5 w-32' />
          <Skeleton className='h-6 w-4/5' />
        </div>
        {hasAction && <Skeleton className='h-11 w-32 rounded-lg' />}
      </div>)}
    </div>
  </>;
}

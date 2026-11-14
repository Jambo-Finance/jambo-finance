import { AccountSettingsSkeleton } from '../account-settings/skeleton';

export function AccountOverviewSkeleton() {
  return <div aria-hidden='true'>
    <div className='account-local-nav'>
      <div className='grid h-11 place-items-center px-2.5'><span className='h-4 w-12 rounded-md bg-border' /></div>
      <div className='grid h-11 place-items-center px-2.5'><span className='h-4 w-16 rounded-md bg-border' /></div>
    </div>
    <div className='account-sheet'><AccountSettingsSkeleton clientActions /></div>
  </div>;
}

export function IntakePageSkeleton({ draftRows }: { draftRows: number | null }) {
  return <div className='account-sheet flow-root' aria-hidden='true'>
    {draftRows !== null ? <div className='account-access'>
      {draftRows > 0 ? <>
        <div className='h-7 w-3/5 rounded-md bg-border' />
        <div className='account-draft-list'>
          {Array.from({ length: draftRows }, (_, row) => <div key={row} className='h-16 rounded-lg bg-border' />)}
        </div>
      </> : <>
        <div className='h-6 w-3/4 rounded-md bg-border' />
        <div className='h-11 rounded-lg bg-border' />
      </>}
    </div> : <>
      <div className='account-intake-conversation'>
        <span className='h-11 w-44 max-w-full rounded-lg bg-border' />
        <span className='h-6 w-44 max-w-full rounded-md bg-border' />
      </div>
      <div className='account-intake-form'>
        <div className='h-6 w-3/4 rounded-md bg-border' />
        {[0, 1, 2, 3].map(row => <div key={row} className='account-intake-field'>
          <span className='h-5 w-32 max-w-full rounded-md bg-border' />
          <span className='h-12 rounded-lg bg-border' />
        </div>)}
        <div className='h-11 w-32 max-w-full rounded-lg bg-border' />
        <div className='h-6 w-4/5 rounded-md bg-border' />
      </div>
    </>}
  </div>;
}

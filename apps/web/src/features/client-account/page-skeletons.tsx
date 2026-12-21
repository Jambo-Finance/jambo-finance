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

export function IntakeProgress({ label }: { label: string }) {
  return <div className='intake-progress grid place-items-center gap-3 text-center'>
    <progress className='h-1 w-24 appearance-none rounded-full border-0 bg-primary text-primary motion-safe:animate-pulse' aria-label={label} />
    <span aria-hidden='true'>{label}</span>
  </div>;
}

export function IntakePageLoading({ guided = false, workspace = false, label }: {
  guided?: boolean; workspace?: boolean; label: string;
}) {
  if (guided) return <section className='guided-intake' data-intake-loading data-guided-workspace={workspace || undefined}>
    <div className='guided-intake-meta' aria-hidden='true' />
    <div className='guided-intake-scene'>
      {/* Wait for the saved chapter before requesting its first photograph. */}
      <div className='intake-chapter-artwork' data-intake-chapter-artwork aria-hidden='true' />
      <div className='guided-intake-card'>
        <span className='guided-intake-glass support-glass support-glass-reading' aria-hidden='true' />
        <IntakeProgress label={label} />
      </div>
    </div>
  </section>;
  return <div className='account-sheet grid min-h-80 place-items-center'><IntakeProgress label={label} /></div>;
}

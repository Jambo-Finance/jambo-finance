import { mergeTailwindClassNames } from '@/lib/tailwind-class-names';

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden="true" data-slot="skeleton" className={mergeTailwindClassNames('block max-w-full rounded-md bg-border', className)} />;
}

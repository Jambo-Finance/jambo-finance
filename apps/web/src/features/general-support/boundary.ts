import type { Binding, StaffQueue } from './contracts';
import type { GeneralSupportController } from './controller';

export type SupportParent = {
  binding(): Binding | null;
  subscribe(listener: () => void): () => void;
  conceal(): void;
  resume(): Promise<unknown>;
  deny(): void;
};
type Visibility = { hidden: boolean; addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void };

/** Synchronous parent subscription; no credentials or admission are cached here. */
export function connectGeneralSupportBoundary(parent: SupportParent, module: GeneralSupportController,
  ticketId?: string, visibility?: Visibility, queue?: StaffQueue) {
  let lastKey: string | null = null, stopped = false, awaitingParentConcealment = visibility?.hidden ?? false;
  function conceal() {
    if (lastKey === null) return;
    lastKey = null;
    module.conceal();
  }
  function synchronize() {
    if (stopped) return;
    const binding = parent.binding();
    if (!binding) awaitingParentConcealment = false;
    if (!binding || visibility?.hidden || awaitingParentConcealment) { conceal(); return; }
    const key = JSON.stringify(binding);
    if (key === lastKey) return;
    lastKey = key;
    module.conceal();
    if (!stopped && lastKey === key) void module.open(binding, ticketId, queue);
  }
  const stop = parent.subscribe(synchronize);
  function visibilityChanged() {
    if (visibility?.hidden) {
      awaitingParentConcealment = parent.binding() !== null;
      conceal();
      return;
    }
    // Let the parent session panel finish handling the visibility event first.
    queueMicrotask(synchronize);
  }
  visibility?.addEventListener('visibilitychange', visibilityChanged);
  // React can replay effects before the first microtask. Start only the live subscription.
  queueMicrotask(synchronize);
  return () => { stopped = true; stop(); visibility?.removeEventListener('visibilitychange', visibilityChanged); module.conceal(); };
}

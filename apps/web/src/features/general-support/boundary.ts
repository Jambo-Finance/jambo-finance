import type { Binding } from './contracts';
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
  ticketId?: string, visibility?: Visibility) {
  let lastKey: string | null = null, stopped = false, blocked = visibility?.hidden ?? false;
  function synchronize() {
    if (stopped || blocked || visibility?.hidden) { module.conceal(); lastKey = null; return; }
    const binding = parent.binding();
    const key = binding ? JSON.stringify(binding) : null;
    if (key === lastKey) return;
    lastKey = key;
    module.conceal();
    if (binding && !stopped && lastKey === key) void module.open(binding, ticketId);
  }
  const stop = parent.subscribe(synchronize);
  async function visibilityChanged() {
    if (visibility?.hidden) {
      blocked = true; lastKey = null; module.conceal(); parent.conceal(); return;
    }
    // Native session, parent membership/profile and module data must reload in order.
    blocked = true; lastKey = null; module.conceal();
    try { await parent.resume(); } catch { /* The parent retains its own recoverable admission error. */ } finally {
      if (!stopped && !visibility?.hidden) { blocked = false; synchronize(); }
    }
  }
  const changed = () => { void visibilityChanged(); };
  visibility?.addEventListener('visibilitychange', changed);
  synchronize();
  return () => { stopped = true; stop(); visibility?.removeEventListener('visibilitychange', changed); module.conceal(); };
}

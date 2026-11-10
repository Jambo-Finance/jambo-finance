'use client';

import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Locale } from '@/localization/routing';
import { createWorkspaceController, type WorkspaceController } from './controller';
import type { WorkspaceLabels } from './labels';

const Context = createContext<{ controller: WorkspaceController; locale: Locale; labels: WorkspaceLabels; origin: string } | null>(null);

export function WorkspaceProvider({ locale, labels, origin, children }: {
  locale: Locale; labels: WorkspaceLabels; origin: string; children: ReactNode;
}) {
  const [controller] = useState(() => createWorkspaceController());
  useEffect(() => () => {
    // Conceal/abort on every effect cleanup, including React's development
    // remount check. The memory-only stores have no global listeners of their
    // own; React and StaffSessionPanel unsubscribe their browser listeners.
    controller.conceal(); controller.session.conceal();
  }, [controller]);
  return <Context value={{ controller, locale, labels, origin }}>{children}</Context>;
}

export function useWorkspace() {
  const value = useContext(Context);
  if (!value) throw new Error('Staff Workspace requires its provider.');
  const state = useSyncExternalStore(value.controller.subscribe, value.controller.getSnapshot, value.controller.getServerSnapshot);
  return { ...value, state };
}

export function workspaceError(labels: WorkspaceLabels, error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
  return labels.errors[code as keyof typeof labels.errors] ?? labels.notices.loadFailed;
}

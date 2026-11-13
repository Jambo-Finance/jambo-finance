'use client';

import { useEffect, useRef } from 'react';
import { useToast, type ToastInput } from '@/components/feedback/toast';
import type { WorkspaceController } from './controller';

export function useWorkspaceActionToast(controller: WorkspaceController) {
  const { toast, dismiss } = useToast();
  const current = useRef<{ id: string; epoch: number; userId: string; sessionId: string } | null>(null);

  useEffect(() => {
    function clear() {
      if (!current.current) return;
      dismiss(current.current.id);
      current.current = null;
    }
    const unsubscribe = controller.subscribe(() => {
      const entry = current.current;
      const { phase, epoch, admission } = controller.getSnapshot();
      if (entry && (phase !== 'active' || epoch !== entry.epoch || admission?.membership.role !== 'admin'
        || admission.viewer.userId !== entry.userId || admission.viewer.sessionId !== entry.sessionId)) clear();
    });
    function concealHiddenToast() { if (document.hidden) clear(); }
    document.addEventListener('visibilitychange', concealHiddenToast);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', concealHiddenToast);
      clear();
    };
  }, [controller, dismiss]);

  return (input: ToastInput) => {
    const { phase, epoch, admission } = controller.getSnapshot();
    if (document.hidden || phase !== 'active' || admission?.membership.role !== 'admin') return;
    if (current.current) dismiss(current.current.id);
    current.current = { id: toast(input), epoch, userId: admission.viewer.userId, sessionId: admission.viewer.sessionId };
  };
}

'use client';

import { useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import type { AccountSetupStatus } from '@/features/authentication/contracts';

export function useFixtureVerificationReturn() {
  const router = useRouter();
  const consumed = useRef(false);
  return useCallback((status: AccountSetupStatus | null) => {
    // The provider publishes null until its current session read is confirmed.
    if (!status || consumed.current) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('onboarding') !== 'sign-in' || url.searchParams.has('error')) return;
    consumed.current = true;
    url.searchParams.delete('onboarding');
    router.replace(`${url.pathname}${url.search}${url.hash}`, { scroll: false });
  }, [router]);
}

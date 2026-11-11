'use client';

import { useEffect, useState } from 'react';

type GreetingPeriod = 'morning' | 'afternoon' | 'evening';

function greetingPeriod(hour: number): GreetingPeriod {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  return 'evening';
}

export function useDashboardGreeting() {
  // The server timezone does not describe the viewer's device.
  const [period, setPeriod] = useState<GreetingPeriod | null>(null);

  useEffect(() => {
    let timer: number | undefined;
    function update() {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const now = new Date();
      const hour = now.getHours();
      setPeriod(greetingPeriod(hour));

      const boundary = [5, 12, 17].find(value => value > hour);
      const next = new Date(now);
      if (boundary === undefined) next.setDate(now.getDate() + 1);
      next.setHours(boundary ?? 5, 0, 0, 0);
      timer = window.setTimeout(update, Math.max(0, next.getTime() - now.getTime()) + 50);
    }

    timer = window.setTimeout(update, 0);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
    };
  }, []);

  return period;
}

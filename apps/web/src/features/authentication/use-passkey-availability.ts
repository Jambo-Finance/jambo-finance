'use client';

import { useEffect, useState } from 'react';
import { inspectPasskeyAvailability, type PasskeyAvailability } from './passkey-capability';

export function usePasskeyAvailability() {
  const [availability, setAvailability] = useState<PasskeyAvailability | 'checking'>('checking');
  useEffect(()=>{
    let current = true;
    void inspectPasskeyAvailability().then(value=>{ if (current) setAvailability(value); });
    return ()=>{ current = false; };
  },[]);
  return availability;
}

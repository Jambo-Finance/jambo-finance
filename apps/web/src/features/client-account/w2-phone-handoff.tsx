'use client';

import { QRCodeSVG } from 'qrcode.react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Locale } from '@/localization/routing';
import { clientW2IntakePath, type ClientW2Selection } from '../tax-filing-cases/client-routes';
import { intakeLabels } from './labels';

export function W2PhoneHandoff({ origin, locale, caseId, selection }: {
  origin: string; locale: Locale; caseId: string; selection: ClientW2Selection;
}) {
  const [open, setOpen] = useState(false);
  const disclosure = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (open) disclosure.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [open]);
  const path = clientW2IntakePath(caseId, selection);
  // The server supplies the account origin. A loopback address on the phone
  // would point at the phone itself.
  if (!path || !origin.startsWith('https://')) return null;
  const url = `${origin}/${locale}${path}`;
  const labels = intakeLabels[locale].Documents;
  const mailto = `mailto:?subject=${encodeURIComponent(labels.phoneEmailSubject)}&body=${encodeURIComponent(url)}`;
  return <details ref={disclosure} className='@container w-full min-w-0 justify-self-stretch' data-w2-phone-handoff onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className='min-h-11 cursor-pointer py-2.5 font-semibold text-primary'>{labels.phoneContinue}</summary>
    {open && <div className='grid justify-items-start gap-x-4 gap-y-1 py-1 @min-[21rem]:grid-cols-[auto_minmax(0,1fr)] @min-[21rem]:items-center'>
      <QRCodeSVG data-w2-phone-qr value={url} size={176} marginSize={4} level='M' aria-hidden='true' />
      <div>
        <p>{labels.phoneInstructions}</p>
        <a className='inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4' href={mailto}>{labels.phoneEmail}</a>
      </div>
    </div>}
  </details>;
}

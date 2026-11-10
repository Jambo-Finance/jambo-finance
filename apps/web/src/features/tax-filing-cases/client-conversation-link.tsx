'use client';

import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { clientConversationLabels } from './client-conversation-labels';

/** Navigation only. The destination authorizes current client membership. */
export function ClientConversationLink({ taxFilingCaseId, locale, onBeforeNavigate }: {
  taxFilingCaseId: string; locale: Locale; onBeforeNavigate?: () => boolean;
}) {
  if (taxFilingCaseId.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taxFilingCaseId)) return null;
  return <Link href={`/account/tax-filing-cases/${taxFilingCaseId}/conversation`} className='account-back-link'
    onClick={event => {
      if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
        && onBeforeNavigate && !onBeforeNavigate()) event.preventDefault();
    }}>
    {clientConversationLabels[locale].openConversation}
  </Link>;
}

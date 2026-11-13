'use client';

import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { isUuidV4 } from '../../lib/route-identifiers';
import { clientConversationLabels } from './client-conversation-labels';
import { clientCaseConversationPath } from './client-routes';

/** Navigation only. The destination authorizes current client membership. */
export function ClientConversationLink({ taxFilingCaseId, locale, onBeforeNavigate }: {
  taxFilingCaseId: string; locale: Locale; onBeforeNavigate?: () => boolean;
}) {
  if (!isUuidV4(taxFilingCaseId)) return null;
  return <Link href={clientCaseConversationPath(taxFilingCaseId)} className='account-back-link'
    onClick={event => {
      if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
        && onBeforeNavigate && !onBeforeNavigate()) event.preventDefault();
    }}>
    {clientConversationLabels[locale].openConversation}
  </Link>;
}

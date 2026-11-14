'use client';

import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { isUuidV4 } from '../../lib/route-identifiers';
import { clientConversationLabels } from './client-conversation-labels';
import { clientCaseConversationPath } from './client-routes';

/** Navigation only. The destination authorizes current client membership. */
export function ClientConversationLink({ taxFilingCaseId, locale, descriptionId, onBeforeNavigate }: {
  taxFilingCaseId: string; locale: Locale; descriptionId?: string; onBeforeNavigate?: () => boolean;
}) {
  if (!isUuidV4(taxFilingCaseId)) return null;
  return <Button asChild variant='secondary' className='text-start'>
    <Link href={clientCaseConversationPath(taxFilingCaseId)} prefetch={false}
      className='client-conversation-link' aria-describedby={descriptionId}
      onClick={onBeforeNavigate && (event => {
        if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
          && !onBeforeNavigate()) event.preventDefault();
      })}>
      {clientConversationLabels[locale].openConversation}
    </Link>
  </Button>;
}

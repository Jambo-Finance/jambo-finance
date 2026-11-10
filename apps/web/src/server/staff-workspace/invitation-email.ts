import 'server-only';

import { getEmailContent } from '../../email/copy';
import { renderEmail } from '../../email/render';
import { sendEmail } from '../email';
import en from '../../../message-catalogs/staff-workspace/en.json';
import sw from '../../../message-catalogs/staff-workspace/sw.json';
import type { InvitationIssue } from './contracts';

type Delivery = NonNullable<InvitationIssue['delivery']>;

/** Reuse the selected Guiding thread template; the link stays server-side. */
export async function renderStaffInvitation(delivery: Delivery, locale: 'en' | 'sw', origin: string) {
  const base = new URL(origin);
  if (base.origin !== origin || !/^[A-Za-z0-9_-]{43}$/.test(delivery.token)) throw new Error('Invalid invitation delivery.');
  const action = new URL(`/${locale}/staff-invitation`, base);
  action.searchParams.set('token', delivery.token);
  const labels = locale === 'sw' ? sw : en;
  const copy = labels.invitations.email;
  const expires = new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  }).format(new Date(delivery.expiresAt));
  return renderEmail({ template: 'access-invitation', locale, sentAt: new Date(), actionUrl: action.href,
    content: { ...getEmailContent('access-invitation', locale), subject: copy.subject,
      preheader: copy.heading, heading: copy.heading, intro: copy.body, cta: copy.cta, advisory: copy.expires,
      details: [{ label: labels.common.role, value: labels.roles.staff },
        { label: labels.common.emailAddress, value: delivery.email }, { label: labels.invitations.expiresAt, value: expires }],
    },
  });
}

export async function deliverStaffInvitation(delivery: Delivery, locale: 'en' | 'sw', origin: string): Promise<void> {
  await sendEmail({ to: delivery.email, ...await renderStaffInvitation(delivery, locale, origin) });
}

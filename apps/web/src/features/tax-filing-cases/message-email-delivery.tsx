import { isEmailDeliveryState, type EmailDeliveryState } from './email-delivery';
import './message-email-delivery.css';

export function MessageEmailDelivery({ value, labels }: {
  value: unknown; labels: Record<Exclude<EmailDeliveryState, 'not-requested'>, string>;
}) {
  if (!isEmailDeliveryState(value) || value === 'not-requested') return null;
  return <span className='conversation-email-delivery' data-email-delivery={value}>{labels[value]}</span>;
}

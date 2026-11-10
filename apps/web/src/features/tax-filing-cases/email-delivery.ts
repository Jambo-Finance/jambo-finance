export const emailDeliveryStates = ['not-requested', 'queued', 'accepted', 'not-sent', 'failed'] as const;
export type EmailDeliveryState = typeof emailDeliveryStates[number];

export function isEmailDeliveryState(value: unknown): value is EmailDeliveryState {
  return typeof value === 'string' && emailDeliveryStates.some(state => state === value);
}

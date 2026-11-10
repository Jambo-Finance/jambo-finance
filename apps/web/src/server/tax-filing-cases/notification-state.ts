export type CaseEmailDelivery = 'not-requested' | 'queued' | 'accepted' | 'not-sent' | 'failed';

/** A message may have separate copies for its admitted recipients. This reports
 * transport progress without exposing addresses, attempts or provider IDs. */
export function caseEmailDelivery(states: readonly string[]): CaseEmailDelivery {
  if (!states.length) return 'not-requested';
  if (states.some(state => !['pending', 'sending', 'accepted', 'skipped', 'failed'].includes(state))) {
    throw new Error('Unknown case mail delivery state.');
  }
  if (states.includes('failed')) return 'failed';
  if (states.some(state => state === 'pending' || state === 'sending')) return 'queued';
  if (states.every(state => state === 'accepted')) return 'accepted';
  // A skipped copy is not represented as accepted, even if another copy was.
  return 'not-sent';
}

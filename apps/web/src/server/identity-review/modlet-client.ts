import 'server-only';
import { z } from 'zod';

// Modlet Identity v1.0.0, https://id.modlet.app/docs#openapi-explorer.
// Relative operations only. No gateway, real credential, callback or browser
// event is trusted as a sandbox connection. Keep network I/O out of Case locks.
const attemptId = z.uuidv4();
const journeyId = z.string().regex(/^jrn_[a-zA-Z0-9_-]{1,120}$/);
const instant = z.iso.datetime({ offset: true });
const created = z.object({
  id: journeyId, env: z.literal('test'), status: z.literal('READY'),
  created_at: instant.optional(), expires_at: instant.optional(),
});
const status = z.object({
  id: journeyId, org_id: z.string().min(1).max(128).refine(id => id === id.trim()), env: z.literal('test'),
  event: z.never().optional(),
  flow: z.literal('kba'), metadata: z.object({ user_id: attemptId }),
  status: z.enum(['PENDING_ACCESS', 'READY', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'EXPIRED']),
  result: z.enum(['passed', 'failed']).nullish(), created_at: instant, expires_at: instant.nullish(),
});

type Reply = Readonly<{ status: number; body: unknown }>;
type Attempt = Readonly<{ attemptId: string; organizationId: string; openedAt: Date; expiresAt: Date }>;
type Journey = Attempt & Readonly<{ journeyId: string }>;

// The age value and test profile are illustrative. No Jambo account name,
// email, form, identity record or raw SSN is accepted as a request parameter.
export function modletPracticeStart(id: string) {
  if (!attemptId.safeParse(id).success) return null;
  return { method: 'POST', path: '/v1/journeys', body: {
    flow: 'kba', target_age: 21, country: 'US', metadata: { user_id: id },
    prefill: { first_name: 'Practice', last_name: 'Example', email: `practice-${id}@example.invalid` },
  } } as const;
}

export function modletPracticeJourney(attempt: Attempt, response: Reply): Journey | null {
  const parsed = created.safeParse(response.body);
  if (response.status !== 201 || !attemptId.safeParse(attempt.attemptId).success || !parsed.success) return null;
  const data = parsed.data;
  const expiresAt = data.expires_at ? new Date(Math.min(Date.parse(data.expires_at), attempt.expiresAt.getTime())) : attempt.expiresAt;
  if (!(attempt.openedAt < expiresAt) || (data.created_at && Date.parse(data.created_at) >= expiresAt.getTime())) return null;
  return { attemptId: attempt.attemptId, organizationId: attempt.organizationId,
    openedAt: attempt.openedAt, expiresAt, journeyId: data.id };
}

export function modletPracticeRead(journey: Journey) {
  if (!journeyId.safeParse(journey.journeyId).success) return null;
  return { method: 'GET', path: `/v1/journeys/${journey.journeyId}` } as const;
}

export function modletPracticeResult(journey: Journey, response: Reply, now: Date) {
  const parsed = status.safeParse(response.body);
  if (response.status !== 200 || !parsed.success) return 'unavailable';
  const record = parsed.data;
  if (record.id !== journey.journeyId || record.org_id !== journey.organizationId
    || record.metadata.user_id !== journey.attemptId
    || !(journey.openedAt <= now && now < journey.expiresAt)
    || Date.parse(record.created_at) > now.getTime() || Date.parse(record.created_at) < journey.openedAt.getTime()
    || (record.expires_at && Date.parse(record.expires_at) <= now.getTime())) return 'unavailable';
  if (record.status === 'COMPLETED' && record.result === 'passed') return 'practice-ready';
  if (record.status === 'FAILED' && record.result === 'failed') return 'failed';
  if (record.result == null && ['READY', 'PENDING_ACCESS', 'IN_PROGRESS'].includes(record.status)) return 'pending';
  return 'unavailable';
}

// Only the local, server-scored city exercise can drive this simulation.
// Reconstruct a deterministic fictional journey after reload without storing
// a vendor ID in the fictional event table. Never synthesize missing proof.
export function simulateModletQuiz(attempt: Omit<Attempt, 'organizationId'>, correct: boolean, now: Date) {
  const request = modletPracticeStart(attempt.attemptId);
  if (!request) return 'unavailable';
  const id = `jrn_${request.body.metadata.user_id}`;
  const journey = modletPracticeJourney({ ...attempt, organizationId: 'fictional' },
    { status: 201, body: { id, status: 'READY', env: 'test' } });
  if (!journey || !modletPracticeRead(journey)) return 'unavailable';
  return modletPracticeResult(journey, { status: 200, body: {
    id, env: 'test', org_id: 'fictional', flow: request.body.flow, metadata: request.body.metadata,
    created_at: attempt.openedAt.toISOString(), status: correct ? 'COMPLETED' : 'FAILED',
    result: correct ? 'passed' : 'failed',
  } }, now);
}

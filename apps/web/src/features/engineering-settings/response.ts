import { parseEngineeringHealthReadResult, type EngineeringHealthReadResult } from '@/server/engineering-settings/health-contracts';

export type { EngineeringHealthReadResult };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: string[]) {
  return Object.keys(value).sort().join(',') === expected.sort().join(',');
}
function viewer(value: unknown, userId: string, sessionId: string) {
  return object(value) && keys(value, ['userId', 'sessionId']) && value.userId === userId && value.sessionId === sessionId;
}
export function engineeringResponseMatchesViewer(value: unknown, userId: string, sessionId: string) {
  return object(value) && viewer(value.viewer, userId, sessionId);
}
/** Validate the same fixed health contract used by the server projection. */
export function readEngineeringHealthResponse(value: unknown, userId: string, sessionId: string): EngineeringHealthReadResult {
  return parseEngineeringHealthReadResult(value, { userId, sessionId });
}

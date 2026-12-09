import 'server-only';

/** The spouse tools use an explicit subset of the configured fictional cases. */
export function configuredSpouseIntakeCaseIds(environment: NodeJS.ProcessEnv, mockCaseIds: readonly string[]): readonly string[] {
  if (environment.NODE_ENV !== 'development' || environment.JAMBO_INTAKE_SPOUSE_INVITATIONS_ENABLED !== 'true') return [];
  const value = environment.JAMBO_INTAKE_SPOUSE_INVITATION_CASE_IDS;
  if (!value || value.length > 2_000) return [];
  const caseIds = value.split(',').map(caseId => caseId.trim());
  return new Set(caseIds).size === caseIds.length && caseIds.every(caseId => mockCaseIds.includes(caseId)) ? caseIds : [];
}

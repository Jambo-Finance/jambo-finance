import { getConstructionPlans, getMigrationPlans, getRollbackPlans } from 'pg-boss';

export const mailQueueSchema = 'application_jobs';
/** Rendering is pure. Applying/upgrading is a separately reviewed migrator action;
 * neither web startup nor the worker owns schema creation or grants. */
export function renderQueueConstruction() { return getConstructionPlans(mailQueueSchema); }
export function renderQueueUpgrade(fromVersion: number) {
  if (!Number.isInteger(fromVersion) || fromVersion < 1) throw new Error('A known queue schema version is required.');
  return getMigrationPlans(mailQueueSchema, fromVersion);
}
export function renderQueueRollback(fromVersion: number) {
  if (!Number.isInteger(fromVersion) || fromVersion < 1) throw new Error('A known queue schema version is required.');
  return getRollbackPlans(mailQueueSchema, fromVersion);
}

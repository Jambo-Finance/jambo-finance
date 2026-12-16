import { isAbsolute } from 'node:path';

export const documentWakeSocketPath = '/run/jambo-finance-document/worker.sock';

export function isDocumentWakeSocketPath(raw: string | undefined) {
  return raw === documentWakeSocketPath;
}

export type IntakeS3ReleaseProfile = Readonly<{
  region: 'us-east-2';
  bucket: string;
  expectedBucketOwner: string;
  kmsKeyArn: string;
  keyPrefix: 'intake/quarantine/';
  workloadRoleArn: string;
  workloadRoleId: string;
}>;

type IntakeDocumentDeployment = Readonly<{
  root: string;
  processorProfilePath: string;
  processorProfileSha256?: string;
  storage: IntakeS3ReleaseProfile;
}>;

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return;
  const row = value as Record<string, unknown>;
  if (Reflect.ownKeys(row).length === keys.length && keys.every(key =>
    Object.hasOwn(Object.getOwnPropertyDescriptor(row, key) ?? {}, 'value'))) return row;
}

export function readIntakeS3ReleaseProfile(input: unknown): IntakeS3ReleaseProfile | undefined {
  const row = exact(input, ['region', 'bucket', 'expectedBucketOwner', 'kmsKeyArn', 'keyPrefix', 'workloadRoleArn', 'workloadRoleId']);
  if (!row) return;
  const { region, bucket, expectedBucketOwner, kmsKeyArn, keyPrefix, workloadRoleArn, workloadRoleId } = row;
  if (region !== 'us-east-2' || typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)
    || bucket.startsWith('jambo-finance-tax-dev-') || typeof expectedBucketOwner !== 'string' || !/^\d{12}$/.test(expectedBucketOwner)
    || typeof kmsKeyArn !== 'string' || keyPrefix !== 'intake/quarantine/'
    || typeof workloadRoleArn !== 'string' || typeof workloadRoleId !== 'string'
    || !/^AROA[A-Z0-9]{12,40}$/.test(workloadRoleId)) return;
  const key = /^arn:aws:kms:us-east-2:(\d{12}):key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.exec(kmsKeyArn);
  const role = /^arn:aws:iam::(\d{12}):role\/[a-zA-Z0-9_+=,.@-]{1,64}$/.exec(workloadRoleArn);
  if (key?.[1] !== expectedBucketOwner || role?.[1] !== expectedBucketOwner) return;
  return Object.freeze({ region, bucket, expectedBucketOwner, kmsKeyArn, keyPrefix, workloadRoleArn, workloadRoleId });
}

const privatePath = (value: unknown): value is string => typeof value === 'string' && value.length <= 1024
  && isAbsolute(value) && !/\p{Cc}/u.test(value) && value === value.trim();

function deployment(value: Record<string, unknown> | undefined): IntakeDocumentDeployment | undefined {
  if (!value || !privatePath(value.root) || !privatePath(value.processorProfilePath)) return;
  const { processorProfileSha256 } = value;
  if (processorProfileSha256 !== undefined
    && (typeof processorProfileSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(processorProfileSha256))) return;
  const storage = readIntakeS3ReleaseProfile(value.storage);
  return storage && Object.freeze({ root: value.root, processorProfilePath: value.processorProfilePath, storage,
    ...(processorProfileSha256 === undefined ? {} : { processorProfileSha256 }) });
}

function deploymentSettings(raw: string, keys: readonly string[]) {
  const parsed: unknown = JSON.parse(raw);
  if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'processorProfileSha256')) {
    return exact(parsed, [...keys, 'processorProfileSha256']);
  }
  return exact(parsed, keys);
}

/** Credential-free settings shared with an owning release check. */
export function readIntakeDocumentDeployment(raw: string | undefined): IntakeDocumentDeployment | undefined {
  if (!raw || raw.length > 4096) return;
  try {
    return deployment(deploymentSettings(raw, ['root', 'processorProfilePath', 'storage']));
  } catch { return; }
}

/** The scanner verifies its own workload role and excludes the known Web role. */
export function readIntakeDocumentWorkerDeployment(raw: string | undefined): IntakeDocumentDeployment | undefined {
  if (!raw || raw.length > 4096) return;
  try {
    const value = deploymentSettings(raw, ['root', 'processorProfilePath', 'storage', 'webWorkloadRoleArn', 'webWorkloadRoleId']);
    const configured = deployment(value);
    if (!value || !configured) return;
    const web = readIntakeS3ReleaseProfile({ ...configured.storage,
      workloadRoleArn: value.webWorkloadRoleArn, workloadRoleId: value.webWorkloadRoleId });
    if (web && web.workloadRoleArn !== configured.storage.workloadRoleArn
      && web.workloadRoleId !== configured.storage.workloadRoleId) return configured;
  } catch { return; }
}

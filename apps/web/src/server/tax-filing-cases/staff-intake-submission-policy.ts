import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { getAuthenticationOrigin, getLocalAuthenticationOrigin } from '../../configuration/authentication-access';
import { getIntakeMockConfiguration } from './intake-mock-runtime';
import { ordinaryPreparationCaseAuthority, ordinaryReplacementAuthority, originalJointAuthority } from './ordinary-intake-authority';
import { getSelectedOrdinaryIntakeApprovalId } from './ordinary-intake-review-runtime';
import { isLocalPreparationPilotEnabled } from './preparation-pilot';

const jointParent = z.strictObject({
  approvalId: z.uuidv4(), taxFilingCaseId: z.uuidv4(), submissionId: z.uuidv4(),
  sourceId: z.uuidv4(), documentVersionId: z.uuidv4(),
});
const jointPreview = jointParent.extend({ childId: z.uuidv4() });
const jointCorrection = jointParent.extend({
  processorProfilePath: z.string().startsWith('/').max(2048),
  processorProfileSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

function readLocalSelection<T>(origin: string | undefined, raw: string | undefined, schema: z.ZodType<T>) {
  if (!raw || raw.length > 3072 || !origin || process.env.JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID !== undefined
    || process.env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT !== undefined || process.env.JAMBO_INTAKE_MOCK_CASE_IDS !== undefined
    || process.env.JAMBO_INTAKE_MOCK_ENABLED === 'true' || !isLocalPreparationPilotEnabled()
    || origin !== getLocalAuthenticationOrigin() || !origin.startsWith('http://localhost:') || new URL(origin).port === '3000') return;
  const fixture = new URL(process.env.DATABASE_URL!).searchParams.get('host');
  if (!fixture) return;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return; }
  const parsed = schema.safeParse(value);
  if (parsed.success) return { selection: parsed.data, storageRoot: `${fixture}/joint-w2-preview` };
}

/** A preview-only selection can never enable a request, upload or Send. */
export function getLocalJointReplacementSettings(origin: string | undefined) {
  if (process.env.JAMBO_LOCAL_JOINT_W2_PREVIEW !== undefined) return;
  return readLocalSelection(origin, process.env.JAMBO_LOCAL_JOINT_W2_REPLACEMENT, jointCorrection);
}

/** One corrected receipt on the owned local fixture. The selected IDs limit
 * the read. The saved request, both adults and the assigned senior still govern it. */
export function getLocalJointPreviewPolicy(origin: string | undefined) {
  if (process.env.JAMBO_LOCAL_JOINT_W2_REPLACEMENT !== undefined) return;
  const local = readLocalSelection(origin, process.env.JAMBO_LOCAL_JOINT_W2_PREVIEW, jointPreview);
  if (!local) return;
  const { approvalId, childId, ...parent } = local.selection;
  if (childId === parent.submissionId) return;
  const scope = Object.freeze(parent);
  return Object.freeze({ approvalId, scope, childId, storageRoot: local.storageRoot,
    authority(caseId: string | SQL<unknown>, submissionId: string | SQL<unknown>): SQL<boolean> {
      return sql<boolean>`(${caseId} = ${scope.taxFilingCaseId}::uuid AND ${submissionId} = ${childId}::uuid
        AND ${ordinaryReplacementAuthority(approvalId, scope, 'sent', undefined, childId)})`;
    },
  });
}

/** Select configured Staff work areas. The reader still checks assignment and package access. */
export function getStaffIntakeSubmissionPolicy(admittedOrigin = getAuthenticationOrigin()) {
  const mock = getIntakeMockConfiguration();
  const approvalId = getSelectedOrdinaryIntakeApprovalId(admittedOrigin);
  const local = !approvalId && !mock ? getLocalJointPreviewPolicy(admittedOrigin) : undefined;
  const correction = !approvalId && !mock ? getLocalJointReplacementSettings(admittedOrigin)?.selection : undefined;
  if (correction) {
    const { approvalId, taxFilingCaseId, submissionId } = correction;
    return { mockCaseIds: [], localJointReceipt: { taxFilingCaseId, parentId: submissionId },
      ordinaryAuthority: (caseId: SQL<unknown>, id: SQL<unknown>) => sql<boolean>`(
        ${caseId} = ${taxFilingCaseId}::uuid AND (
          (${id} = ${submissionId}::uuid AND ${originalJointAuthority(approvalId, correction)})
          OR ${ordinaryReplacementAuthority(approvalId, correction, 'sent', undefined, id)}))` };
  }
  const ordinaryAuthority = approvalId
    ? (caseId: SQL<unknown>, submissionId: SQL<unknown>) => ordinaryPreparationCaseAuthority(approvalId, caseId, submissionId)
    : local?.authority;
  if (!mock && !ordinaryAuthority) return;
  return { mockCaseIds: mock?.caseIds ?? [], ...(ordinaryAuthority ? { ordinaryAuthority } : {}),
    ...(local ? { localJointReceipt: { taxFilingCaseId: local.scope.taxFilingCaseId, childId: local.childId } } : {}),
    ...(mock?.replacementReceipts ? { replacementReceipts: true as const } : {}) };
}

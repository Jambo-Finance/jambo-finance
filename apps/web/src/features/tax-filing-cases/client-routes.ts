import { isUuidV4 } from '../../lib/route-identifiers';

export const clientIntakePath = '/dashboard/intake';
export const legacyClientIntakePath = '/account/intake';

type ClientCasePage = 'intake' | 'conversation';
type ClientCaseRoute = { caseId: string; page: ClientCasePage };
export type ClientCasePath = `/dashboard/tax-filing-cases/${string}/${ClientCasePage}`;

export function clientCaseIntakePath(caseId: string): `/dashboard/tax-filing-cases/${string}/intake` {
  return `/dashboard/tax-filing-cases/${caseId.toLowerCase()}/intake`;
}

export type ClientIntakeReceiptPath = `${ReturnType<typeof clientCaseIntakePath>}?receiptId=${string}`;

export function clientIntakeReceiptPath(caseId: string, receiptId: string): ClientIntakeReceiptPath | null {
  if (!isUuidV4(caseId) || !isUuidV4(receiptId)) return null;
  return `${clientCaseIntakePath(caseId)}?receiptId=${receiptId.toLowerCase()}`;
}

/** An invalid receipt selection stays out of the draft editor. */
export function readIntakeReceiptSelection(parameters: Pick<URLSearchParams, 'getAll' | 'keys'>) {
  const values = parameters.getAll('receiptId');
  if (!values.length) return null;
  if (values.length !== 1 || !isUuidV4(values[0]) || [...parameters.keys()].some(key => key !== 'receiptId')) {
    return { valid: false } as const;
  }
  return { valid: true, receiptId: values[0].toLowerCase() } as const;
}

export type ClientReplacementSelection = { valid: false } | { valid: true; replacementRequestId: string };
export type ClientReplacementIntakePath = `${ReturnType<typeof clientCaseIntakePath>}?replacementRequestId=${string}`;

/** An explicit malformed replacement request must not fall back to ordinary Intake. */
export function readReplacementSelection(parameters: Pick<URLSearchParams, 'getAll' | 'keys'>): ClientReplacementSelection | null {
  const values = parameters.getAll('replacementRequestId');
  if (values.length === 0) return null;
  if (values.length !== 1 || [...parameters.keys()].some(key => key !== 'replacementRequestId')) return { valid: false };
  const value = values[0];
  return value === 'current' || isUuidV4(value)
    ? { valid: true, replacementRequestId: value.toLowerCase() } : { valid: false };
}

/** A destination hint only; the request-specific Case service owns admission. */
export function clientReplacementIntakePath(caseId: string, replacementRequestId: string): ClientReplacementIntakePath | null {
  if (!isUuidV4(caseId) || replacementRequestId !== 'current' && !isUuidV4(replacementRequestId)) return null;
  return `${clientCaseIntakePath(caseId)}?replacementRequestId=${replacementRequestId.toLowerCase()}`;
}

export type ClientRequestedFilesPath = `/dashboard/tax-filing-cases/${string}/requested-files/${string}`;

export function clientRequestedFilesPath(caseId: string, requestId: string): ClientRequestedFilesPath | null {
  if (!isUuidV4(caseId) || !isUuidV4(requestId)) return null;
  return `/dashboard/tax-filing-cases/${caseId.toLowerCase()}/requested-files/${requestId.toLowerCase()}`;
}

export type ClientPracticeReturnSelection = { taxFilingCaseId: string; returnVersionId: string; reviewRevision: number };
export type ClientPracticeReturnPath = `/dashboard?practiceReturn=${string}&returnVersionId=${string}&reviewRevision=${number}`;

/** The exact selection survives sign-in. The signer service owns admission. */
export function readClientPracticeReturnSelection(parameters: Pick<URLSearchParams, 'getAll' | 'keys'>) {
  const caseIds = parameters.getAll('practiceReturn');
  if (!caseIds.length) return null;
  const versions = parameters.getAll('returnVersionId');
  const revisions = parameters.getAll('reviewRevision');
  const [taxFilingCaseId] = caseIds;
  const [returnVersionId] = versions;
  const [revision] = revisions;
  if (caseIds.length !== 1 || versions.length !== 1 || revisions.length !== 1 || [...parameters.keys()].length !== 3
    || ![taxFilingCaseId, returnVersionId].every((id) => isUuidV4(id) && id === id.toLowerCase())
    || !/^[1-9]\d{0,9}$/u.test(revision) || Number(revision) > 2_147_483_647) return { valid: false } as const;
  return { valid: true, selection: { taxFilingCaseId, returnVersionId, reviewRevision: Number(revision) } } as const;
}

export function clientPracticeReturnPath({ taxFilingCaseId, returnVersionId, reviewRevision }:
  ClientPracticeReturnSelection): ClientPracticeReturnPath {
  return `/dashboard?practiceReturn=${taxFilingCaseId}&returnVersionId=${returnVersionId}&reviewRevision=${reviewRevision}`;
}

export type ClientW2Slot = { formNumber: number; part: 'whole' | `page-${number}`; replacesVersionId?: string };
export type ClientW2Selection = { sourceId: string; personId?: string; slot?: ClientW2Slot };
export type ClientW2IntakePath = `${ReturnType<typeof clientCaseIntakePath>}?w2=${string}`;

function positiveOrdinal(value: string | undefined) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && String(number) === value;
}

function readW2Slot(value: string): ClientW2Slot | null {
  const [form, part, replacesVersionId, ...extra] = value.split('.');
  if (!positiveOrdinal(form) || extra.length
    || (part !== 'whole' && (!part?.startsWith('page-') || !positiveOrdinal(part.slice(5))))
    || (replacesVersionId !== undefined && !isUuidV4(replacesVersionId))) return null;
  return { formNumber: Number(form), part: part as ClientW2Slot['part'], ...(replacesVersionId && { replacesVersionId }) };
}

/** A navigation hint reopens a choice only if the admitted document list still offers that exact action. */
export function clientW2IntakePath(caseId: string, selection: ClientW2Selection): ClientW2IntakePath | null {
  if (!isUuidV4(caseId) || !isUuidV4(selection.sourceId)
    || selection.personId !== undefined && !isUuidV4(selection.personId)) return null;
  const value = selection.personId ? `${selection.sourceId}.${selection.personId}` : selection.sourceId;
  const slot = selection.slot;
  if (!slot) return `${clientCaseIntakePath(caseId)}?w2=${value}`;
  const file = `${slot.formNumber}.${slot.part}${slot.replacesVersionId ? `.${slot.replacesVersionId}` : ''}`;
  return readW2Slot(file) ? `${clientCaseIntakePath(caseId)}?w2=${value}~${file}` : null;
}

export function readW2Selection(parameters: Pick<URLSearchParams, 'getAll' | 'keys'>): ClientW2Selection | null {
  if ([...parameters.keys()].some(key => key !== 'w2')) return null;
  const values = parameters.getAll('w2');
  if (values.length !== 1) return null;
  const [employer, file, ...extra] = values[0].split('~');
  const parts = employer.split('.');
  if (extra.length || parts.length > 2 || !parts.every(isUuidV4)) return null;
  const selection = parts.length === 2 ? { sourceId: parts[0], personId: parts[1] } : { sourceId: parts[0] };
  if (file === undefined) return selection;
  const slot = readW2Slot(file);
  return slot ? { ...selection, slot } : null;
}

export function clientCaseConversationPath(caseId: string): `/dashboard/tax-filing-cases/${string}/conversation` {
  return `/dashboard/tax-filing-cases/${caseId.toLowerCase()}/conversation`;
}

/** Match the page shape before validating its identifier. Proxy uses it to reject malformed records. */
export function readClientCaseRouteSegments(pathname: string): ClientCaseRoute | null {
  const current = /^\/dashboard\/tax-filing-cases\/([^/]+)\/(intake|conversation)$/.exec(pathname);
  if (current?.[0] === pathname) return { caseId: current[1], page: current[2] === 'intake' ? 'intake' : 'conversation' };
  const legacy = /^\/account\/tax-filing-cases\/([^/]+)\/conversation$/.exec(pathname);
  return legacy?.[0] === pathname ? { caseId: legacy[1], page: 'conversation' } : null;
}

export function readClientCasePath(pathname: string): ClientCaseRoute | null {
  const route = readClientCaseRouteSegments(pathname);
  return route && isUuidV4(route.caseId) ? { caseId: route.caseId.toLowerCase(), page: route.page } : null;
}

export function readClientIntakePath(pathname: string): { caseId: string | null } | null {
  if (pathname === clientIntakePath || pathname === legacyClientIntakePath) return { caseId: null };
  const route = readClientCasePath(pathname);
  return route?.page === 'intake' ? { caseId: route.caseId } : null;
}

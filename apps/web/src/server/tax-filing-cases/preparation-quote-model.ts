import { createHash } from 'node:crypto';

// The standalone checker and the protected request use the same office terms.
// The named founder must still be authorized on the current case.
export function readPreparationQuoteDeployment(raw: unknown, approvalId: string | undefined) {
  if (!approvalId || typeof raw !== 'string' || raw.length > 32768) return;
  let row: Record<string, unknown>;
  try { row = JSON.parse(raw); } catch { return; }
  if (!row || typeof row !== 'object' || Array.isArray(row)
    || Object.keys(row).sort().join(',') !== 'approvalId,founderUserId,termsId,termsSha256,termsText') return;
  const { founderUserId, termsId, termsText, termsSha256 } = row;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (row.approvalId !== approvalId || !uuid.test(approvalId) || typeof termsId !== 'string' || !uuid.test(termsId)
    || typeof founderUserId !== 'string' || !founderUserId || founderUserId.length > 256 || !founderUserId.isWellFormed()
    || founderUserId.trim() !== founderUserId || /\p{Cc}/u.test(founderUserId)
    || typeof termsText !== 'string' || !termsText.trim() || !termsText.isWellFormed() || termsText.includes('\0')
    || typeof termsSha256 !== 'string' || createHash('sha256').update(termsText).digest('hex') !== termsSha256) return;
  return Object.freeze({ founderUserId, terms: Object.freeze({ termsId, termsText, termsSha256 }) });
}

/** The Case service supplies this scope from the current saved Send, checked
 * package, assignment, completeness receipt and named payer under its locks. */
export type PreparationQuoteScope = Readonly<{
  caseId: string;
  submissionId: string;
  assignmentId: string;
  completenessRequestId: string;
  assignedSeniorUserId: string;
  payerUserId: string;
  payerAccessRevision: number;
}>;

export type PreparationQuoteReference = Readonly<{
  quoteId: string;
  revision: number;
  amountCents: number;
  currency: 'USD';
  termsId: string;
  termsSha256: string;
}>;

export type PreparationStartReceipt = Readonly<{
  taxFilingCaseId: string;
  submissionId: string;
  assignmentId: string;
  requestId: string;
  caseRevision: number;
  workflowState: 'PREP_IN_PROGRESS';
  admittedAt: string;
  quoteId: string;
}>;

type PreparationQuoteProposal = PreparationQuoteReference & Readonly<{
  scope: PreparationQuoteScope;
  termsText: string;
  proposerUserId: string;
}>;

type PreparationQuoteApproval = Readonly<{
  id: string;
  quoteId: string;
  founderUserId: string;
}>;

type PreparationQuoteAcceptance = Readonly<{
  approvalId: string;
  payerUserId: string;
  payerAccessRevision: number;
}>;

export type CurrentPreparationQuote = Readonly<{ reference: PreparationQuoteReference; termsText: string }>
  & (Readonly<{ state: 'proposed' }>
    | Readonly<{ state: 'approved' | 'accepted'; approvalId: string }>);

const scopeKeys = ['caseId', 'submissionId', 'assignmentId', 'completenessRequestId', 'assignedSeniorUserId',
  'payerUserId', 'payerAccessRevision'] as const satisfies readonly (keyof PreparationQuoteScope)[];

export function matchesPreparationQuote(expected: PreparationQuoteReference, current: PreparationQuoteReference): boolean {
  return expected.quoteId === current.quoteId && expected.revision === current.revision
    && expected.amountCents === current.amountCents && expected.currency === current.currency
    && expected.termsId === current.termsId && expected.termsSha256 === current.termsSha256;
}

/** Run on the latest price for the Case, including drafts. The caller
 * resolves current actor authority and governs each read and write. */
export function readCurrentPreparationQuote(input: Readonly<{
  scope: PreparationQuoteScope;
  currentTerms: Readonly<{ termsId: string; termsSha256: string }>;
  proposal: PreparationQuoteProposal | null;
  directFounderUserId?: string;
  approval: PreparationQuoteApproval | null;
  acceptance: PreparationQuoteAcceptance | null;
}>): CurrentPreparationQuote | null {
  const { scope, proposal, approval, acceptance, currentTerms } = input;
  if (!proposal || !scopeKeys.every(key => proposal.scope[key] === scope[key])
    || proposal.proposerUserId !== scope.assignedSeniorUserId || !Number.isSafeInteger(proposal.revision) || proposal.revision < 1
    || !Number.isSafeInteger(proposal.amountCents) || proposal.amountCents < 1 || proposal.currency !== 'USD'
    || proposal.termsId !== currentTerms.termsId || proposal.termsSha256 !== currentTerms.termsSha256
    || !proposal.termsText.trim() || !proposal.termsText.isWellFormed()
    || createHash('sha256').update(proposal.termsText).digest('hex') !== proposal.termsSha256) return null;
  const { quoteId, revision, amountCents, currency, termsId, termsSha256, termsText } = proposal;
  const quote = { reference: { quoteId, revision, amountCents, currency, termsId, termsSha256 }, termsText };
  let approvalId: string;
  if (input.directFounderUserId !== undefined) {
    if (approval || input.directFounderUserId !== proposal.proposerUserId || input.directFounderUserId === scope.payerUserId) return null;
    approvalId = quoteId;
  } else {
    if (!approval || approval.quoteId !== quoteId || approval.founderUserId === proposal.proposerUserId
      || approval.founderUserId === scope.payerUserId) return { ...quote, state: 'proposed' };
    approvalId = approval.id;
  }
  const accepted = acceptance?.approvalId === approvalId && acceptance.payerUserId === scope.payerUserId
    && acceptance.payerAccessRevision === scope.payerAccessRevision;
  return { ...quote, state: accepted ? 'accepted' : 'approved', approvalId };
}

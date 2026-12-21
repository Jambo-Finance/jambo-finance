import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCaseGuidedIntakeHandoff } from './tax-filing-case-guided-intake';
import { preparationAction, preparationPickup } from './tax-filing-case-preparation';

// The Staff proposal or direct founder offer holds the quote ID, price and terms.
// The Case service rechecks current access, evidence and latest revision under
// the Case lock. A changed offer starts a separate chain.
export const preparationQuoteEvent = pgTable('tax_filing_preparation_quote_event', {
  id: uuid('id').primaryKey(),
  caseId: uuid('case_id').notNull(),
  submissionId: uuid('submission_id').notNull(),
  assignmentId: uuid('assignment_id').notNull(),
  completenessRequestId: uuid('completeness_request_id').notNull(),
  proposerUserId: text('proposer_user_id').notNull(),
  payerUserId: text('payer_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  payerAccessRevision: integer('payer_access_revision').notNull(),
  revision: integer('revision').notNull(),
  kind: text('kind', { enum: ['proposal', 'founder-offer', 'approval', 'acceptance'] }).notNull(),
  previousId: uuid('previous_id'),
  previousKind: text('previous_kind', { enum: ['proposal', 'founder-offer', 'approval'] }),
  actorUserId: text('actor_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  actorSessionId: text('actor_session_id').notNull(),
  authorityRevision: integer('authority_revision').notNull(),
  requestId: uuid('request_id').notNull(),
  commandSha256: text('command_sha256').notNull(),
  amountCents: bigint('amount_cents', { mode: 'number' }),
  currency: text('currency', { enum: ['USD'] }),
  termsId: uuid('terms_id'),
  termsText: text('terms_text'),
  termsSha256: text('terms_sha256'),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  completenessOperation: text('completeness_operation', { enum: ['confirmCompleteness'] }).notNull().default('confirmCompleteness'),
}, t => [
  foreignKey({ name: 'preparation_quote_submission_fk', columns: [t.caseId, t.submissionId],
    foreignColumns: [taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, taxFilingCaseGuidedIntakeHandoff.id] }).onDelete('restrict'),
  foreignKey({ name: 'preparation_quote_assignment_fk', columns: [t.caseId, t.assignmentId],
    foreignColumns: [preparationPickup.caseId, preparationPickup.id] }).onDelete('restrict'),
  foreignKey({ name: 'preparation_quote_completeness_fk',
    columns: [t.assignmentId, t.completenessOperation, t.submissionId, t.proposerUserId, t.completenessRequestId],
    foreignColumns: [preparationAction.pickupId, preparationAction.operation, preparationAction.inputId,
      preparationAction.actorUserId, preparationAction.requestId] }).onDelete('restrict'),
  uniqueIndex('preparation_quote_request_uq').on(t.actorUserId, t.requestId),
  uniqueIndex('preparation_quote_revision_uq').on(t.caseId, t.revision, t.kind),
  uniqueIndex('preparation_quote_price_uq').on(t.caseId, t.revision)
    .where(sql`${t.kind} IN ('proposal', 'founder-offer')`),
  uniqueIndex('preparation_quote_scope_uq').on(t.id, t.kind, t.caseId, t.revision, t.assignmentId, t.submissionId,
    t.proposerUserId, t.completenessRequestId, t.payerUserId, t.payerAccessRevision),
  foreignKey({ name: 'preparation_quote_previous_fk',
    columns: [t.previousId, t.previousKind, t.caseId, t.revision, t.assignmentId, t.submissionId,
      t.proposerUserId, t.completenessRequestId, t.payerUserId, t.payerAccessRevision],
    foreignColumns: [t.id, t.kind, t.caseId, t.revision, t.assignmentId, t.submissionId,
      t.proposerUserId, t.completenessRequestId, t.payerUserId, t.payerAccessRevision] }).onDelete('restrict'),
  check('preparation_quote_receipt_ck', sql`
    ${t.completenessOperation} = 'confirmCompleteness' AND ${t.revision} > 0
    AND ${t.authorityRevision} > 0 AND ${t.payerAccessRevision} > 0
    AND ${t.proposerUserId} <> ${t.payerUserId} AND isfinite(${t.recordedAt})
    AND octet_length(${t.actorSessionId}) BETWEEN 1 AND 256 AND ${t.actorSessionId} ~ '[^[:space:]]'
    AND ${t.commandSha256} COLLATE "C" ~ '^[0-9a-f]{64}$'`),
  check('preparation_quote_chain_ck', sql`
    CASE ${t.kind}
      WHEN 'proposal' THEN ${t.previousId} IS NULL AND ${t.previousKind} IS NULL AND ${t.actorUserId} = ${t.proposerUserId}
      WHEN 'founder-offer' THEN ${t.previousId} IS NULL AND ${t.previousKind} IS NULL AND ${t.actorUserId} = ${t.proposerUserId}
      WHEN 'approval' THEN ${t.previousId} IS NOT NULL AND ${t.previousKind} IS NOT DISTINCT FROM 'proposal'
        AND ${t.actorUserId} NOT IN (${t.proposerUserId}, ${t.payerUserId})
      WHEN 'acceptance' THEN ${t.previousId} IS NOT NULL AND ${t.previousKind} IS NOT NULL
        AND ${t.previousKind} IN ('approval', 'founder-offer')
        AND ${t.actorUserId} = ${t.payerUserId} AND ${t.authorityRevision} = ${t.payerAccessRevision}
      ELSE FALSE
    END`),
  check('preparation_quote_terms_ck', sql`
    CASE WHEN ${t.kind} IN ('proposal', 'founder-offer') THEN
      ${t.amountCents} IS NOT NULL AND ${t.amountCents} BETWEEN 1 AND 9007199254740991
      AND ${t.currency} IS NOT DISTINCT FROM 'USD' AND ${t.termsId} IS NOT NULL
      AND ${t.termsText} IS NOT NULL AND ${t.termsText} ~ '[^[:space:]]'
      AND ${t.termsSha256} IS NOT NULL AND ${t.termsSha256} = encode(sha256(convert_to(${t.termsText}, 'UTF8')), 'hex')
    ELSE ${t.amountCents} IS NULL AND ${t.currency} IS NULL AND ${t.termsId} IS NULL
      AND ${t.termsText} IS NULL AND ${t.termsSha256} IS NULL
    END`),
]);

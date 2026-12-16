import 'server-only';

import { createHash } from 'node:crypto';
import { canonicalEmail } from '@jambo-finance/mail/config';
import { and, eq, isNull } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { identityPracticeSigningRequest } from '../../database/identity-practice-signing-requests';
import { taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { taxFilingCaseNotificationPreference } from '../../database/tax-filing-case-notifications';
import { practiceAuthorizationExpectedKey, type PracticeAuthorizationExpected } from '../../features/client-identity/practice-authorization-contracts';
import { clientPracticeReturnPath } from '../../features/tax-filing-cases/client-routes';
import type { TaxFilingCaseContext } from '../tax-filing-cases/transactions';

type Transaction = TaxFilingCaseContext['transaction'];
type SavedRequest = typeof identityPracticeSigningRequest.$inferSelect;

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function readRecipient(transaction: Transaction, taxFilingCaseId: string, recipientUserId: string) {
  const access = taxFilingCaseClientAccess;
  const preference = taxFilingCaseNotificationPreference;
  const [row] = await transaction.select({ email: user.email, membershipRevision: access.revision,
    locale: preference.locale, preferenceRevision: preference.membershipRevision })
    .from(access).innerJoin(user, eq(user.id, access.userId))
    .leftJoin(preference, and(eq(preference.taxFilingCaseId, access.taxFilingCaseId), eq(preference.userId, access.userId)))
    .where(and(eq(access.taxFilingCaseId, taxFilingCaseId), eq(access.userId, recipientUserId),
      isNull(access.revokedAt), eq(user.emailVerified, true))).limit(1);
  if (!row) return null;
  const recipientEmail = canonicalEmail(row.email);
  const locale = row.preferenceRevision === row.membershipRevision && row.locale === 'sw' ? 'sw' : 'en';
  return { recipientEmail, recipientEmailHash: digest(recipientEmail), membershipRevision: row.membershipRevision, locale } as const;
}

function matchesRequest(row: SavedRequest, expected: PracticeAuthorizationExpected, recipientUserId: string) {
  return row.recipientUserId === recipientUserId
    && practiceAuthorizationExpectedKey(row.expected) === practiceAuthorizationExpectedKey(expected);
}

async function readAdmittedContact(transaction: Transaction, saved: SavedRequest) {
  const contact = await readRecipient(transaction, saved.taxFilingCaseId, saved.recipientUserId);
  if (!contact || saved.membershipRevision !== contact.membershipRevision
    || saved.locale !== contact.locale || saved.recipientEmailHash !== contact.recipientEmailHash) return null;
  return contact;
}

function capturePublication(saved: SavedRequest) {
  const { expected, recipientUserId, taxFilingCaseId, taxpayerSubjectId, signerGrantId } = saved;
  return { id: saved.id, deliveryMode: 'capture-only', taxFilingCaseId,
    taxpayerSubjectId, signerGrantId, signerGrantRevision: expected.signerGrantRevision,
    identityInputRevision: expected.identityInputRevision, identitySubjectRevision: expected.identitySubjectRevision,
    approvalEventId: expected.approvalEventId, returnVersionId: expected.returnVersionId,
    reviewRevision: expected.reviewRevision, form8879ArtifactVersionId: expected.form8879.artifactVersionId,
    recipientUserId, membershipRevision: saved.membershipRevision, locale: saved.locale,
    protectedPath: clientPracticeReturnPath(expected) } as const;
}

/** Capture writer for withOwnPracticeSigningRequest. That service rechecks the
 * current signer, exact approval and unsigned form on the same transaction. */
export async function recordPracticeSigningRequest(transaction: Transaction,
  expected: PracticeAuthorizationExpected, recipientUserId: string) {
  const { taxFilingCaseId, taxpayerSubjectId, signerGrantId } = expected;
  const recipient = await readRecipient(transaction, taxFilingCaseId, recipientUserId);
  if (!recipient) return null;
  const { locale, membershipRevision, recipientEmailHash } = recipient;
  const bindingKey = digest(JSON.stringify([recipientUserId, practiceAuthorizationExpectedKey(expected)]));
  const [inserted] = await transaction.insert(identityPracticeSigningRequest).values({ taxFilingCaseId,
    taxpayerSubjectId, signerGrantId, recipientUserId, locale, membershipRevision, recipientEmailHash, bindingKey, expected })
    .onConflictDoNothing({ target: identityPracticeSigningRequest.bindingKey }).returning();
  const saved = inserted ?? (await transaction.select().from(identityPracticeSigningRequest)
    .where(eq(identityPracticeSigningRequest.bindingKey, bindingKey)).limit(1))[0];
  if (!saved || !matchesRequest(saved, expected, recipientUserId)) {
    throw new Error('The saved practice signing request does not match its admitted request.');
  }
  if (!await readAdmittedContact(transaction, saved)) {
    if (inserted) throw new Error('The practice signing request recipient changed during capture.');
    return null;
  }
  return capturePublication(saved);
}

/** Capture-only read for the same locked signer admission. Never creates an
 * event when a replayed request no longer has a current invitation. */
export async function readPracticeSigningRequest(transaction: Transaction, eventId: string,
  expected: PracticeAuthorizationExpected, recipientUserId: string) {
  const [saved] = await transaction.select().from(identityPracticeSigningRequest).where(and(
    eq(identityPracticeSigningRequest.id, eventId), eq(identityPracticeSigningRequest.taxFilingCaseId, expected.taxFilingCaseId),
    eq(identityPracticeSigningRequest.taxpayerSubjectId, expected.taxpayerSubjectId),
    eq(identityPracticeSigningRequest.recipientUserId, recipientUserId))).limit(1);
  if (!saved || !matchesRequest(saved, expected, recipientUserId)) return null;
  const contact = await readAdmittedContact(transaction, saved);
  return contact ? { ...capturePublication(saved), recipientEmail: contact.recipientEmail } : null;
}

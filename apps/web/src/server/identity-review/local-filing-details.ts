import 'server-only';

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import { identityPracticeVerificationEvent as event } from '../../database/identity-practice-verification';
import type { PracticeAuthorizationExpected } from '../../features/client-identity/practice-authorization-contracts';
import { fictionalFilingExample, type PracticeFilingDetails } from '../../features/client-identity/practice-filing-details';
import { isLocalPreparationPilotEnabled } from '../tax-filing-cases/preparation-pilot';
import type { TaxFilingCaseTransaction } from '../tax-filing-cases/transactions';
import { fail, fields } from './errors';
import { practiceAdultInputDecision, type PracticeAdultInputs } from './policy';

type FixturePerson = Readonly<{
  sample: 'primary' | 'spouse';
  idPdf: string;
  source: PracticeAdultInputs;
  returnVersionId: string;
  approvalEventId: string;
  reviewRevision: number;
  formVersionId: string;
}>;

function closed(): never { fail('IDENTITY_COLLECTION_UNAVAILABLE', 'SERVICE_UNAVAILABLE'); }

// Only the temporary Next child has this capability. The ordinary tax file
// store accepts W-2s and supporting documents, never identity evidence.
export async function localPracticeDirectory(child: 'filing-details' | 'practice-signing') {
  if (!isLocalPreparationPilotEnabled()) closed();
  const socket = new URL(process.env.DATABASE_URL!).searchParams.get('host')!;
  const root = join(socket, 'native-private-documents');
  if (root !== process.env.JAMBO_INTAKE_MOCK_STORAGE_DIRECTORY) closed();
  const folder = join(root, child);
  for (const path of [root, folder]) {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) closed();
  }
  return folder;
}

function checkedDetails(value: unknown, person: FixturePerson): PracticeFilingDetails {
  const example = { ...fictionalFilingExample(person.sample), idPdf: person.idPdf };
  const data = fields(value, Object.keys(example));
  for (const [key, required] of Object.entries(example)) {
    if (data[key] !== required) fail('INVALID_REQUEST', 'BAD_REQUEST');
  }
  return data as PracticeFilingDetails;
}

/** The first committed review opens only after the complete synthetic
 * submission. Its ID locates the sealed record, never any personal data.
 * A failed final authorization check rolls back that reference. Unreferenced
 * bytes disappear with the private fixture and can never authorize a retry. */
export async function localFilingDetails(tx: TaxFilingCaseTransaction, userId: string,
  expected: PracticeAuthorizationExpected, save?: { details: unknown }) {
  const folder = await localPracticeDirectory('filing-details');
  const { records, key } = JSON.parse(process.env.JAMBO_LOCAL_PRACTICE_ADULTS ?? '{}') as {
    records: FixturePerson[]; key: string;
  };
  if (!Array.isArray(records) || records.length !== 2 || new Set(records.map(r => r.sample)).size !== 2
    || records[0].idPdf === records[1].idPdf || typeof key !== 'string' || !/^[\w-]{43}$/.test(key)
    || expected.identityInputRevision !== 1) closed();
  const selection = { taxFilingCaseId: expected.taxFilingCaseId, taxYear: expected.taxYear, taxpayerUserId: userId,
    taxpayerSubjectId: expected.taxpayerSubjectId, signerGrantId: expected.signerGrantId, identityInputRevision: 1 };
  const matches = records.filter(r => r.returnVersionId === expected.returnVersionId && r.approvalEventId === expected.approvalEventId
    && r.reviewRevision === expected.reviewRevision && r.formVersionId === expected.form8879.artifactVersionId
    && practiceAdultInputDecision(selection, r.source).state === 'practice-only');
  if (matches.length !== 1) closed();
  const [person] = matches;
  if (!['primary', 'spouse'].includes(person.sample) || typeof person.idPdf !== 'string' || person.idPdf.length > 4096
    || !/^JVBERi0[A-Za-z0-9+/]+={0,2}$/.test(person.idPdf)) closed();
  const input = save ? checkedDetails(save.details, person) : null;
  const [published] = await tx.select({ id: event.id }).from(event).where(and(
    eq(event.kind, 'review-started'), eq(event.actorUserId, userId), eq(event.taxFilingCaseId, expected.taxFilingCaseId),
    eq(event.taxpayerSubjectId, expected.taxpayerSubjectId), eq(event.signerGrantId, expected.signerGrantId),
    eq(event.signerGrantRevision, expected.signerGrantRevision), eq(event.identityInputRevision, expected.identityInputRevision),
    eq(event.approvalEventId, expected.approvalEventId), eq(event.returnVersionId, expected.returnVersionId),
    eq(event.reviewRevision, expected.reviewRevision), eq(event.formVersionId, expected.form8879.artifactVersionId),
  )).orderBy(asc(event.recordedAt), asc(event.id)).limit(1);
  if (!published && !input) return { step: 'details', sample: person.sample, idPdf: person.idPdf } as const;
  const reviewId = published?.id ?? randomUUID();
  const path = join(folder, reviewId);
  const aad = Buffer.from(JSON.stringify(['fictional-filing-details-v1', userId, expected, person.source, reviewId]));
  const secret = Buffer.from(key, 'base64url');
  if (!published) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(input), 'utf8'), cipher.final()]);
    await writeFile(path, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]), { flag: 'wx', mode: 0o600 });
  }
  const stat = await lstat(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 8192) closed();
  const encoded = await readFile(path);
  const decipher = createDecipheriv('aes-256-gcm', secret, encoded.subarray(0, 12));
  decipher.setAAD(aad);
  decipher.setAuthTag(encoded.subarray(12, 28));
  const plain = Buffer.concat([decipher.update(encoded.subarray(28)), decipher.final()]);
  try {
    const details = checkedDetails(JSON.parse(plain.toString('utf8')), person);
    const source = { ...person.source, filingDetails: { ...person.source.filingDetails!,
      fullSsnPresent: details.ssn.length === 9, streetAddressPresent: Boolean(details.street) } };
    return { step: 'saved', source, firstReviewId: published ? undefined : reviewId } as const;
  } finally { plain.fill(0); }
}

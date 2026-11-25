import { importTaxFilingCaseEmail, maximumCaseEmailBytes, validCaseEmailUid } from './importer.js';
import type { CaseEmailImportPorts, CaseEmailImportReceipt } from './importer.js';

type Cursor = Readonly<{ mailbox: string; folder: 'INBOX'; uidValidity: number; lastUid: number; fencingGeneration: number }>;

// One configured INBOX session. An adapter must open it read-only, fetch
// exact full-message literals without setting Seen, and return all ascending
// available UIDs up to the requested limit, with no hidden filtering.
type ReadOnlyCaseMailbox = {
  mailbox: string;
  uidValidity: number;
  upperUid: number; // Searched-through fence, at most captured UIDNEXT minus one.
  nextUids(after: number, through: number, limit: number): Promise<readonly number[]>;
  fetchRaw(uid: number): Promise<{
    uidValidity: number;
    uid: number;
    receivedAt: Date;
    literalBytes: number;
    reportedSize?: number;
    chunks: AsyncIterable<Uint8Array>;
  }>;
};

const batchLimit = 25;

/** The caller owns the mailbox lease and cursor. advance must compare the full
 * source tuple and current enabled, unexpired lease inside its transaction.
 * A reset after UIDVALIDITY change is an explicit operator decision. */
export async function captureCaseMailboxBatch(source: ReadOnlyCaseMailbox, inputCheckpoint: Cursor,
  advance: (expected: Cursor, next: Cursor, receipt: CaseEmailImportReceipt) => Promise<boolean>,
  importer: CaseEmailImportPorts, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const checkpoint = Object.freeze({ ...inputCheckpoint });
  const { mailbox, uidValidity, upperUid } = source;
  if (mailbox !== checkpoint.mailbox || checkpoint.folder !== 'INBOX'
    || importer.scope?.mailbox !== checkpoint.mailbox || importer.scope.folder !== checkpoint.folder
    || !Number.isSafeInteger(checkpoint.fencingGeneration) || checkpoint.fencingGeneration < 1
    || !validCaseEmailUid(uidValidity)
    || !validCaseEmailUid(checkpoint.uidValidity) || (checkpoint.lastUid !== 0 && !validCaseEmailUid(checkpoint.lastUid))
    || (upperUid !== 0 && !validCaseEmailUid(upperUid))) {
    throw new Error('Invalid Case mailbox checkpoint.');
  }
  if (uidValidity !== checkpoint.uidValidity) {
    return { state: 'epoch-changed' as const, observedUidValidity: uidValidity };
  }
  if (upperUid < checkpoint.lastUid) throw new Error('Case mailbox UID fence moved backwards.');
  const available = upperUid === checkpoint.lastUid ? [] : await source.nextUids(checkpoint.lastUid, upperUid, batchLimit);
  signal?.throwIfAborted();
  if (!Array.isArray(available) || available.length > batchLimit) throw new Error('Invalid Case mailbox UID batch.');
  const uids = [...available];
  if (uids.some((uid, index) =>
    !validCaseEmailUid(uid) || uid > upperUid || uid <= (index === 0 ? checkpoint.lastUid : uids[index - 1]))) {
    throw new Error('Invalid Case mailbox UID batch.');
  }

  let cursor = Object.freeze({ ...checkpoint });
  const receipts = [];
  for (const uid of uids) {
    signal?.throwIfAborted();
    const fetched = await source.fetchRaw(uid);
    signal?.throwIfAborted();
    if (!validCaseEmailUid(fetched.uidValidity)) throw new Error('Invalid Case mailbox UIDVALIDITY.');
    if (fetched.uidValidity !== checkpoint.uidValidity) {
      return { state: 'epoch-changed' as const, observedUidValidity: fetched.uidValidity };
    }
    if (fetched.uid !== uid || !Number.isSafeInteger(fetched.literalBytes)
      || fetched.literalBytes < 1) {
      throw new Error('Invalid Case mailbox MIME literal.');
    }
    if (fetched.literalBytes > maximumCaseEmailBytes) {
      return { state: 'blocked' as const, reason: 'oversize' as const, uid, cursor, receipts };
    }
    // IMAP reported message size is diagnostic. The literal length and
    // actual bytes determine whether the entire source was captured.
    const raw = Buffer.alloc(fetched.literalBytes);
    let capturedBytes = 0;
    for await (const chunk of fetched.chunks) {
      signal?.throwIfAborted();
      if (chunk.byteLength > raw.length - capturedBytes) throw new Error('Case mailbox MIME literal exceeded its length.');
      raw.set(chunk, capturedBytes);
      capturedBytes += chunk.byteLength;
    }
    if (capturedBytes !== raw.length) throw new Error('Case mailbox MIME literal was incomplete.');

    signal?.throwIfAborted();
    const receipt = await importTaxFilingCaseEmail({
      mailbox: cursor.mailbox, folder: cursor.folder, uidValidity: cursor.uidValidity, uid,
      fencingGeneration: cursor.fencingGeneration, receivedAt: fetched.receivedAt, raw,
    }, importer);
    signal?.throwIfAborted();
    if (receipt.outcome === 'pending-reference') {
      return { state: 'waiting-reference' as const, uid, cursor, receipts,
        nextAttemptAt: new Date(receipt.nextAttemptAt), deadlineAt: new Date(receipt.deadlineAt) };
    }
    const next = Object.freeze({ ...cursor, lastUid: uid });
    if (!await advance(cursor, next, receipt)) throw new Error('Case mailbox checkpoint changed.');
    cursor = next;
    receipts.push({ uid, receipt, capturedBytes,
      reportedSizeMismatch: fetched.reportedSize !== undefined && fetched.reportedSize !== capturedBytes });
  }
  return { state: 'complete' as const, cursor, receipts };
}

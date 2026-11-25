import { createHash } from 'node:crypto';
import { parseAddressHeader, simpleParser, type ParsedMail } from 'mailparser';
import { maximumCaseEmailBytes, validCaseEmailUid, type CaseEmailInspection, type CaseEmailSource } from './importer.js';
import { withCaseMailboxBoundary } from './boundary.js';

/** Receiver facts must come from an independently verified receiving boundary.
 * Headers inside an .eml, including Authentication-Results, are not that proof. */
export type CaseReceiverEvidence = Readonly<{
  profileId: string;
  source: Readonly<Pick<CaseEmailSource, 'mailbox' | 'folder' | 'uidValidity' | 'uid'>>;
  rawSha256: string;
  authenticatedSender: string;
  direct: true;
  forwarded: false;
}>;

export type CaseMailInspectionOptions = {
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  receiverEvidence: {
    profileId: string;
    lookup(input: Readonly<{ source: CaseEmailSource; rawSha256: string }>, signal?: AbortSignal): Promise<CaseReceiverEvidence | null>;
  };
};

const maximumHeadersBytes = 64 * 1024;
const maximumPlainReplyBytes = 32768;
const maximumHeaderLines = 256;
const atom = "[A-Za-z0-9!#$%&'*+\\/=?^_`{|}~-]+";
const dotAtom = `${atom}(?:\\.${atom})*`;
const messageIdPattern = new RegExp(`^<${dotAtom}@${dotAtom}>$`);
const addressLocalPattern = new RegExp(`^${dotAtom}$`);
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const authorityHeaders = new Set(['from', 'sender', 'return-path', 'message-id', 'in-reply-to', 'references',
  'content-type', 'content-transfer-encoding', 'content-disposition']);

/** A deliberately supported RFC 5322 dot-atom subset; unusual/obsolete forms go to review. */
export function normalizeCaseMessageId(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 254 && messageIdPattern.test(value) ? value : null;
}

/** Case-folding matches the existing Case recipient comparison and preserves plus aliases. */
export function normalizeCaseEmailAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 320 || /[^\x21-\x7e]/.test(value)) return null;
  const separator = value.indexOf('@');
  if (separator < 1 || separator !== value.lastIndexOf('@')) return null;
  const local = value.slice(0, separator), domain = value.slice(separator + 1).toLowerCase();
  if (local.length > 64 || domain.length > 253 || !addressLocalPattern.test(local)
    || !domain.split('.').every(label => domainLabelPattern.test(label))) return null;
  return `${local.toLowerCase()}@${domain}`;
}

function unusable(attachments = false): CaseEmailInspection {
  return Object.freeze({ messageId: null, inReplyTo: null, plainReply: null,
    attachments, authenticatedDirectSender: null });
}

/** Reject malformed root header syntax before the maintained MIME parser repairs it. */
function hasBoundedRootHeaders(raw: Buffer): boolean {
  const crlfEnd = raw.indexOf('\r\n\r\n'), lfEnd = raw.indexOf('\n\n');
  const end = crlfEnd >= 0 && (lfEnd < 0 || crlfEnd < lfEnd) ? crlfEnd : lfEnd;
  if (end < 1 || end > maximumHeadersBytes) return false;
  const lines = raw.subarray(0, end).toString('latin1').split(/\r?\n/);
  if (lines.length > maximumHeaderLines) return false;
  let hasHeader = false;
  for (const line of lines) {
    if (!line.length || line.length > 998 || [...line].some(character => {
      const value = character.charCodeAt(0);
      return value < 32 && value !== 9 || value === 127;
    })) return false;
    if (/^[ \t]/.test(line)) {
      if (!hasHeader) return false;
    } else {
      const colon = line.indexOf(':');
      if (colon < 1 || !/^[\x21-\x39\x3b-\x7e]+$/.test(line.slice(0, colon))) return false;
      hasHeader = true;
    }
  }
  return hasHeader;
}

function singleAddress(value: string): string | null {
  const addresses = parseAddressHeader(value, { decodePunycode: false }).value;
  if (addresses.length !== 1 || addresses[0].group !== undefined) return null;
  return normalizeCaseEmailAddress(addresses[0].address);
}

function inspectedHeaders(message: ParsedMail): {
  messageId: string; inReplyTo: string; sender: string; automatic: boolean;
} | null {
  const headers = new Map<string, string[]>();
  for (const header of message.headerLines) {
    const key = header.key.trim();
    if (authorityHeaders.has(key) && key !== header.key) return null;
    const colon = header.line.indexOf(':');
    if (colon < 1 || header.line.slice(0, colon).toLowerCase() !== key) return null;
    // Validate IDs before MailParser's convenience properties can repair or decode them.
    const value = header.line.slice(colon + 1).replace(/\r?\n[ \t]+/g, ' ').trim();
    const values = headers.get(key) ?? [];
    values.push(value);
    headers.set(key, values);
    if (authorityHeaders.has(key) && values.length > 1) return null;
  }
  const ownId = normalizeCaseMessageId(headers.get('message-id')?.[0]);
  const parentId = normalizeCaseMessageId(headers.get('in-reply-to')?.[0]);
  const from = headers.get('from')?.[0], sender = from ? singleAddress(from) : null;
  if (!ownId || !parentId || !sender) return null;
  const senderHeader = headers.get('sender')?.[0];
  if (senderHeader !== undefined && singleAddress(senderHeader) !== sender) return null;
  const returnPath = headers.get('return-path')?.[0];
  if (returnPath !== undefined && !/^<[^<>]+>$/.test(returnPath)) return null;
  if (returnPath !== undefined && !normalizeCaseEmailAddress(returnPath.slice(1, -1))) return null;
  const references = headers.get('references')?.[0];
  if (references !== undefined && (!references.trim().length
    || !references.trim().split(/[ \t]+/).every(value => normalizeCaseMessageId(value)))) return null;
  const automatic = [...headers].some(([key, values]) => key.startsWith('resent-') || key.startsWith('list-')
    || key === 'x-autoreply' || key === 'x-autorespond'
    || (key === 'auto-submitted' && values.some(value => value.trim().toLowerCase() !== 'no'))
    || (key === 'precedence' && values.some(value => /^(?:bulk|list|junk)(?:[ \t;]|$)/i.test(value.trim())))
    || (headers.get('content-type') ?? []).some(value => /^(?:multipart\/report|message\/)/i.test(value.trim())));
  return { messageId: ownId, inReplyTo: parentId, sender, automatic };
}

function validPlainReply(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n');
  if (!text.trim().length || text.includes('\u0000') || Buffer.byteLength(text, 'utf8') > maximumPlainReplyBytes
    || Buffer.from(text, 'utf8').toString('utf8') !== text) return null;
  return text;
}

export function createCaseMailInspection(options: CaseMailInspectionOptions) {
  const mailbox = options?.scope?.mailbox, folder = options?.scope?.folder;
  const profileId = options?.receiverEvidence?.profileId;
  if (typeof mailbox !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(mailbox) || folder !== 'INBOX'
    || typeof profileId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(profileId)
    || typeof options?.receiverEvidence?.lookup !== 'function') throw new Error('Case receiver evidence configuration is required.');
  const lookup = options.receiverEvidence.lookup.bind(options.receiverEvidence);
  return Object.freeze({
    async inspect(input: Buffer, suppliedSource: CaseEmailSource, signal?: AbortSignal): Promise<CaseEmailInspection> {
      signal?.throwIfAborted();
      if (!Buffer.isBuffer(input) || !input.length || input.length > maximumCaseEmailBytes
        || suppliedSource?.mailbox !== mailbox || suppliedSource.folder !== folder
        || !validCaseEmailUid(suppliedSource.uidValidity) || !validCaseEmailUid(suppliedSource.uid)
        || !Number.isSafeInteger(suppliedSource.fencingGeneration) || suppliedSource.fencingGeneration < 1) {
        throw new Error('Invalid Case mail inspection input.');
      }
      const source = Object.freeze({ mailbox, folder, uidValidity: suppliedSource.uidValidity,
        uid: suppliedSource.uid, fencingGeneration: suppliedSource.fencingGeneration });
      const raw = Buffer.from(input), rawSha256 = createHash('sha256').update(raw).digest('hex');
      if (!hasBoundedRootHeaders(raw)) return unusable();
      let parsed: ParsedMail;
      try {
        // A global 32-part limit also bounds nesting. Embedded messages remain attachments.
        parsed = await simpleParser(raw, { maxHeadSize: maximumHeadersBytes, maxChildNodes: 32,
          ignoreEmbedded: true, skipHtmlToText: true, skipTextToHtml: true,
          skipTextLinks: true, skipImageLinks: true, keepCidLinks: true,
          keepDeliveryStatus: true, checksumAlgo: false });
      } catch {
        return unusable();
      }
      signal?.throwIfAborted();
      const attachments = parsed.attachments.length > 0;
      let headers: ReturnType<typeof inspectedHeaders>;
      try {
        headers = inspectedHeaders(parsed);
      } catch {
        return unusable(attachments);
      }
      if (!headers) return unusable(attachments);
      const base = { messageId: headers.messageId, inReplyTo: headers.inReplyTo,
        plainReply: null, attachments, authenticatedDirectSender: null };
      if (attachments || headers.automatic) return Object.freeze(base);
      const values = parsed.from?.value;
      if (values?.length !== 1 || values[0].group !== undefined
        || normalizeCaseEmailAddress(values[0].address) !== headers.sender
        || parsed.messageId !== headers.messageId || parsed.inReplyTo !== headers.inReplyTo) return unusable();
      const plainReply = validPlainReply(parsed.text);
      if (!plainReply) return Object.freeze(base);
      let evidence: CaseReceiverEvidence | null;
      try {
        evidence = await withCaseMailboxBoundary(signal,
          activeSignal => lookup(Object.freeze({ source, rawSha256 }), activeSignal));
      } catch {
        // A receiver outage must retry, while absent/mismatched proof remains a review disposition.
        throw new Error('Case sender evidence is unavailable.');
      }
      const proof = evidence && { profileId: evidence.profileId, rawSha256: evidence.rawSha256,
        direct: evidence.direct, forwarded: evidence.forwarded, authenticatedSender: evidence.authenticatedSender,
        mailbox: evidence.source?.mailbox, folder: evidence.source?.folder,
        uidValidity: evidence.source?.uidValidity, uid: evidence.source?.uid };
      const authenticatedDirectSender = proof?.profileId === profileId
        && proof.rawSha256 === rawSha256 && proof.direct === true && proof.forwarded === false
        && proof.mailbox === mailbox && proof.folder === folder
        && proof.uidValidity === source.uidValidity && proof.uid === source.uid
        && normalizeCaseEmailAddress(proof.authenticatedSender) === headers.sender ? headers.sender : null;
      return Object.freeze({ ...base, plainReply, authenticatedDirectSender });
    },
  });
}

/** Inspect an operator-acquired provider original. Matching headers bind its
 * content to a delivery; the caller separately establishes source provenance. */
export async function inspectCaseOutboundMime(input: Buffer, expected: Readonly<{
  deliveryId: string; fromAddress: string; recipientEmail: string; replyToAddress: string;
}>): Promise<Readonly<{ messageId: string; rawSha256: string; byteCount: number }> | null> {
  if (!Buffer.isBuffer(input) || !input.length || input.length > maximumCaseEmailBytes
    || !expected || typeof expected.deliveryId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(expected.deliveryId)) return null;
  // Snapshot caller values and exact bytes before the asynchronous parser runs.
  const deliveryId = expected.deliveryId;
  const fromAddress = normalizeCaseEmailAddress(expected.fromAddress);
  const recipientEmail = normalizeCaseEmailAddress(expected.recipientEmail);
  const replyToAddress = normalizeCaseEmailAddress(expected.replyToAddress);
  if (!fromAddress || !recipientEmail || !replyToAddress) return null;
  const raw = Buffer.from(input);
  if (!hasBoundedRootHeaders(raw)) return null;
  try {
    const parsed = await simpleParser(raw, { maxHeadSize: maximumHeadersBytes, maxChildNodes: 32,
      ignoreEmbedded: true, skipHtmlToText: true, skipTextToHtml: true,
      skipTextLinks: true, skipImageLinks: true, keepCidLinks: true,
      keepDeliveryStatus: true, checksumAlgo: false });
    const uniqueHeaders = new Set([...authorityHeaders, 'to', 'reply-to', 'cc', 'bcc', 'x-jambo-finance-delivery-id']);
    const headers = new Map<string, string[]>();
    for (const header of parsed.headerLines) {
      const key = header.key.trim();
      if (uniqueHeaders.has(key) && key !== header.key) return null;
      const colon = header.line.indexOf(':');
      if (colon < 1 || header.line.slice(0, colon).toLowerCase() !== key
        || key.startsWith('resent-') || ['cc', 'bcc', 'in-reply-to', 'references'].includes(key)) return null;
      const value = header.line.slice(colon + 1).replace(/\r?\n[ \t]+/g, ' ').trim();
      const values = headers.get(key) ?? [];
      values.push(value);
      headers.set(key, values);
      if (uniqueHeaders.has(key) && values.length > 1) return null;
    }
    const messageId = normalizeCaseMessageId(headers.get('message-id')?.[0]);
    const from = headers.get('from')?.[0], to = headers.get('to')?.[0], replyTo = headers.get('reply-to')?.[0];
    if (!messageId || parsed.messageId !== messageId
      || !from || singleAddress(from) !== fromAddress
      || !to || singleAddress(to) !== recipientEmail
      || !replyTo || singleAddress(replyTo) !== replyToAddress
      || headers.get('x-jambo-finance-delivery-id')?.[0] !== deliveryId
      || parsed.attachments.length > 0) return null;
    const sender = headers.get('sender')?.[0];
    if (sender !== undefined && singleAddress(sender) !== fromAddress) return null;
    const returnPath = headers.get('return-path')?.[0];
    if (returnPath !== undefined && (!/^<[^<>]+>$/.test(returnPath)
      || !normalizeCaseEmailAddress(returnPath.slice(1, -1)))) return null;
    if ((headers.get('content-type') ?? []).some(value => /^(?:multipart\/report|message\/)/i.test(value))) return null;
    return Object.freeze({ messageId, rawSha256: createHash('sha256').update(raw).digest('hex'), byteCount: raw.length });
  } catch {
    return null;
  }
}

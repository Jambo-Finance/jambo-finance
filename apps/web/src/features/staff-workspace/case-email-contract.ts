import { isUuid } from '../../lib/route-identifiers';

/** Safe presentation contract. Raw mail, provider IDs and storage keys stay in Case. */
export const caseEmailActions = ['checkReplies', 'retryOriginal', 'verifyOriginal'] as const;
export type CaseEmailAction = typeof caseEmailActions[number];
export type CaseEmailViewer = { userId: string; sessionId: string };
export type CaseEmailMailbox = {
  id: string; label: string; lastSuccessfulCheck: string | null; canCheckReplies: boolean;
};
export type CaseEmailMessage = {
  id: string; case: { id: string; reference: string } | null; receivedAt: string;
  conversation: 'waiting' | 'added' | 'review' | 'not-added';
  original: 'waiting' | 'saving' | 'saved' | 'failed' | 'unavailable';
  verification: { state: 'verified' | 'unavailable' | 'mismatch'; checkedAt: string } | null;
  reason: 'sender' | 'thread' | 'expired' | 'access' | 'save' | 'unmatched' | 'original-missing' | 'integrity' | null;
  canRetry: boolean; canVerify: boolean;
};
export type CaseEmailOperation = {
  id: string; requestId: string; action: CaseEmailAction; mailboxId: string; messageId: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed'; updatedAt: string;
};
export type CaseEmailPage = {
  viewer: CaseEmailViewer; available: boolean; mailboxes: CaseEmailMailbox[];
  selectedMailboxId: string | null; messages: CaseEmailMessage[];
  operations: CaseEmailOperation[]; nextAfter: string | null;
};
export type CaseEmailRead = { viewer: CaseEmailViewer; mailboxId?: string; after?: string };
export type CaseEmailCommand = { viewer: CaseEmailViewer; action: CaseEmailAction;
  mailboxId: string; messageId: string | null; requestId: string };
export type CaseEmailReceipt = { viewer: CaseEmailViewer; operation: CaseEmailOperation };

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, expected: string) => Object.keys(v).sort().join(',') === expected;
const text = (v: unknown, maximum: number): v is string => typeof v === 'string' && v.trim().length > 0
  && v.length <= maximum && !Array.from(v).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const uuid = (v: unknown): v is string => typeof v === 'string' && isUuid(v);
const instant = (v: unknown): v is string => typeof v === 'string' && v.length <= 40
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const viewer = (v: unknown): v is CaseEmailViewer => object(v) && keys(v, 'sessionId,userId')
  && text(v.userId, 128) && text(v.sessionId, 128);
const oneOf = (v: unknown, options: readonly string[]) => typeof v === 'string' && options.includes(v);

function mailbox(v: unknown): v is CaseEmailMailbox {
  return object(v) && keys(v, 'canCheckReplies,id,label,lastSuccessfulCheck') && uuid(v.id) && text(v.label, 120)
    && (v.lastSuccessfulCheck === null || instant(v.lastSuccessfulCheck)) && typeof v.canCheckReplies === 'boolean';
}
function message(v: unknown): v is CaseEmailMessage {
  if (!object(v) || !keys(v, 'canRetry,canVerify,case,conversation,id,original,reason,receivedAt,verification')
    || !uuid(v.id) || !instant(v.receivedAt) || !(v.case === null || object(v.case) && keys(v.case, 'id,reference')
      && uuid(v.case.id) && text(v.case.reference, 80))
    || !oneOf(v.conversation, ['waiting', 'added', 'review', 'not-added'])
    || !oneOf(v.original, ['waiting', 'saving', 'saved', 'failed', 'unavailable'])
    || !(v.reason === null || oneOf(v.reason, ['sender', 'thread', 'expired', 'access', 'save', 'unmatched', 'original-missing', 'integrity']))
    || typeof v.canRetry !== 'boolean' || typeof v.canVerify !== 'boolean'
    || v.canRetry && v.original !== 'failed' || v.canVerify && v.original !== 'saved'
    || ['review', 'not-added'].includes(String(v.conversation)) && v.reason === null) return false;
  return v.verification === null || object(v.verification) && keys(v.verification, 'checkedAt,state')
    && oneOf(v.verification.state, ['verified', 'unavailable', 'mismatch']) && instant(v.verification.checkedAt)
    && (v.verification.state !== 'verified' || v.original === 'saved');
}
function operation(v: unknown): v is CaseEmailOperation {
  return object(v) && keys(v, 'action,id,mailboxId,messageId,requestId,status,updatedAt')
    && uuid(v.id) && uuid(v.requestId) && uuid(v.mailboxId) && oneOf(v.action, caseEmailActions)
    && (v.action === 'checkReplies' ? v.messageId === null : uuid(v.messageId))
    && oneOf(v.status, ['queued', 'running', 'succeeded', 'failed']) && instant(v.updatedAt);
}
function invalid(): never { throw new Error('Invalid Case email response.'); }

/** Used at both publication and receipt; unknown fields cannot leak raw evidence. */
export function readCaseEmailPage(v: unknown): CaseEmailPage {
  if (!object(v) || !keys(v, 'available,mailboxes,messages,nextAfter,operations,selectedMailboxId,viewer') || !viewer(v.viewer)
    || typeof v.available !== 'boolean' || !Array.isArray(v.mailboxes) || v.mailboxes.length > 25 || !v.mailboxes.every(mailbox)
    || new Set(v.mailboxes.map(row => row.id)).size !== v.mailboxes.length
    || !Array.isArray(v.messages) || v.messages.length > 25 || !v.messages.every(message)
    || new Set(v.messages.map(row => row.id)).size !== v.messages.length
    || !Array.isArray(v.operations) || v.operations.length > 25 || !v.operations.every(operation)
    || new Set(v.operations.map(row => row.id)).size !== v.operations.length
    || !(v.nextAfter === null || uuid(v.nextAfter) && v.nextAfter === v.messages.at(-1)?.id)) return invalid();
  if (v.available ? !v.mailboxes.some(row => row.id === v.selectedMailboxId)
      || v.operations.some(row => row.mailboxId !== v.selectedMailboxId)
    : v.mailboxes.length || v.messages.length || v.operations.length || v.selectedMailboxId !== null || v.nextAfter !== null) return invalid();
  return v as CaseEmailPage;
}
export function readCaseEmailReceipt(v: unknown): CaseEmailReceipt {
  if (!object(v) || !keys(v, 'operation,viewer') || !viewer(v.viewer) || !operation(v.operation)) return invalid();
  return v as CaseEmailReceipt;
}

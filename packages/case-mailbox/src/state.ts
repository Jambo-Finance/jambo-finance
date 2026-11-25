import { sql } from 'drizzle-orm';
import { validCaseEmailUid } from './importer.js';
import type { CaseEmailImportPorts, CaseEmailSource } from './importer.js';

export type CaseMailboxCursor = Readonly<{
  mailbox: string;
  folder: 'INBOX';
  uidValidity: number;
  lastUid: number;
  fencingGeneration: number;
}>;
export type CaseMailboxConnection = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  close: () => Promise<void>;
};
type Scope = Readonly<{ mailbox: string; folder: 'INBOX' }>;
type ParkedReason = 'epoch-changed' | 'oversize';
type Options = {
  scope: Scope;
  owner: string;
  leaseSeconds: number;
  openConnection: () => Promise<CaseMailboxConnection>;
};
type Claim = Readonly<{ state: 'claimed'; cursor: CaseMailboxCursor } | { state: 'busy' | 'changed' | 'unavailable' }>;

const table = 'public.tax_filing_case_email_mailbox';
const projection = 'mailbox,folder,uid_validity,last_uid,fencing_generation,enabled,parked_reason,lease_owner';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const generation = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** Only source-state SQL lives here. The caller supplies separate restricted
 * connections; no default pool, credentials, IMAP or storage are created. */
export function createCaseMailboxStateRepository(options: Options) {
  if (!options || typeof options.scope?.mailbox !== 'string'
    || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(options.scope.mailbox) || options.scope.folder !== 'INBOX'
    || typeof options.owner !== 'string' || !uuid.test(options.owner) || !Number.isInteger(options.leaseSeconds) || options.leaseSeconds < 1
    || options.leaseSeconds > 300 || typeof options.openConnection !== 'function') {
    throw new Error('Invalid Case mailbox state configuration.');
  }
  const scope = Object.freeze({ mailbox: options.scope.mailbox, folder: options.scope.folder });
  const owner = options.owner.toLowerCase(), leaseSeconds = options.leaseSeconds;
  const openConnection = options.openConnection;
  const sourceAdmissions = new WeakMap<object, string>();

  function validCursor(cursor: CaseMailboxCursor) {
    return !!cursor && cursor.mailbox === scope.mailbox && cursor.folder === scope.folder && validCaseEmailUid(cursor.uidValidity)
      && (cursor.lastUid === 0 || validCaseEmailUid(cursor.lastUid)) && generation(cursor.fencingGeneration);
  }
  function requireCursor(cursor: CaseMailboxCursor) {
    if (!validCursor(cursor)) throw new Error('Invalid Case mailbox cursor.');
    return Object.freeze({ mailbox: cursor.mailbox, folder: cursor.folder, uidValidity: cursor.uidValidity,
      lastUid: cursor.lastUid, fencingGeneration: cursor.fencingGeneration });
  }
  function cursorFrom(row: Record<string, unknown>): CaseMailboxCursor {
    const cursor = Object.freeze({ mailbox: String(row.mailbox), folder: row.folder as 'INBOX',
      uidValidity: Number(row.uid_validity), lastUid: Number(row.last_uid), fencingGeneration: Number(row.fencing_generation) });
    if (!validCursor(cursor)) throw new Error('Invalid persisted Case mailbox cursor.');
    return cursor;
  }
  const matches = (left: CaseMailboxCursor, right: CaseMailboxCursor) => left.uidValidity === right.uidValidity
    && left.lastUid === right.lastUid && left.fencingGeneration === right.fencingGeneration;
  const tuple = (cursor: CaseMailboxCursor) => [scope.mailbox, scope.folder, cursor.uidValidity, cursor.fencingGeneration];

  async function transaction<T>(action: (connection: CaseMailboxConnection) => Promise<T>) {
    const connection = await openConnection();
    let result: T;
    try {
      await connection.query('BEGIN');
      await connection.query("SELECT set_config('lock_timeout','5s',true),set_config('statement_timeout','10s',true)");
      await connection.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['case-email:' + scope.mailbox]);
      result = await action(connection);
      await connection.query('COMMIT');
    } catch (error) {
      try { await connection.query('ROLLBACK'); } catch { /* Preserve the operation failure. */ }
      try { await connection.close(); } catch { /* Preserve the operation failure. */ }
      throw error;
    }
    await connection.close();
    return result;
  }
  async function lock(connection: CaseMailboxConnection) {
    const { rows: [row] } = await connection.query(`SELECT ${projection} FROM ${table}
      WHERE mailbox=$1 AND folder=$2 FOR UPDATE`, [scope.mailbox, scope.folder]);
    return row;
  }
  async function load() {
    const connection = await openConnection();
    try {
      const { rows: [row] } = await connection.query(`SELECT ${projection} FROM ${table} WHERE mailbox=$1 AND folder=$2`,
        [scope.mailbox, scope.folder]);
      if (!row) return null;
      if (typeof row.enabled !== 'boolean' || ![null, 'epoch-changed', 'oversize'].includes(row.parked_reason as string | null)) {
        throw new Error('Invalid persisted Case mailbox state.');
      }
      return Object.freeze({ cursor: cursorFrom(row), enabled: row.enabled,
        parkedReason: row.parked_reason as ParkedReason | null });
    } finally { await connection.close(); }
  }
  async function claim(input: CaseMailboxCursor): Promise<Claim> {
    const expected = requireCursor(input);
    return transaction<Claim>(async connection => {
      const row = await lock(connection);
      if (!row || row.enabled !== true || row.parked_reason !== null) return { state: 'unavailable' };
      const current = cursorFrom(row);
      if (!matches(current, expected)) return { state: 'changed' };
      // This fresh statement executes after the row lock, preserving the real
      // database clock rather than a predicate evaluated before a lock wait.
      const { rows: [clock] } = await connection.query(`SELECT lease_expires_at>clock_timestamp() AS live
        FROM ${table} WHERE mailbox=$1 AND folder=$2`, [scope.mailbox, scope.folder]);
      if (clock?.live === true) return { state: 'busy' };
      if (current.fencingGeneration === Number.MAX_SAFE_INTEGER) return { state: 'unavailable' };
      const { rows: [claimed] } = await connection.query(`UPDATE ${table} SET fencing_generation=fencing_generation+1,
        lease_owner=$3::uuid,lease_expires_at=clock_timestamp()+$4::integer*interval '1 second',updated_at=clock_timestamp()
        WHERE mailbox=$1 AND folder=$2 RETURNING ${projection}`, [scope.mailbox, scope.folder, owner, leaseSeconds]);
      if (!claimed) throw new Error('Case mailbox claim was not retained.');
      return { state: 'claimed', cursor: cursorFrom(claimed) };
    });
  }
  async function renew(input: CaseMailboxCursor) {
    const cursor = requireCursor(input);
    return transaction(async connection => {
      await lock(connection);
      const result = await connection.query(`UPDATE ${table} SET
        lease_expires_at=clock_timestamp()+$7::integer*interval '1 second',updated_at=clock_timestamp()
        WHERE mailbox=$1 AND folder=$2 AND uid_validity=$3 AND fencing_generation=$4
          AND lease_owner=$5::uuid AND last_uid=$6 AND enabled AND parked_reason IS NULL
          AND lease_expires_at>clock_timestamp()`, [...tuple(cursor), owner, cursor.lastUid, leaseSeconds]);
      return result.rowCount === 1;
    });
  }
  async function advance(expectedInput: CaseMailboxCursor, nextInput: CaseMailboxCursor, receipt: { id: string }) {
    const expected = requireCursor(expectedInput), next = requireCursor(nextInput);
    const receiptId = receipt?.id;
    if (next.uidValidity !== expected.uidValidity || next.fencingGeneration !== expected.fencingGeneration
      || next.lastUid <= expected.lastUid || typeof receiptId !== 'string' || !uuid.test(receiptId)) {
      throw new Error('Invalid Case mailbox acknowledgment.');
    }
    return transaction(async connection => {
      await lock(connection);
      const result = await connection.query(`UPDATE ${table} s SET last_uid=$7,updated_at=clock_timestamp()
        WHERE s.mailbox=$1 AND s.folder=$2 AND s.uid_validity=$3 AND s.fencing_generation=$4
          AND s.lease_owner=$5::uuid AND s.last_uid=$6 AND s.enabled AND s.parked_reason IS NULL
          AND s.lease_expires_at>clock_timestamp() AND EXISTS (
            SELECT 1 FROM public.tax_filing_case_email_import i WHERE i.id=$8::uuid
              AND i.mailbox=s.mailbox AND i.folder=s.folder AND i.uid_validity=s.uid_validity
              AND i.uid=$7 AND i.outcome IN ('imported','review','duplicate'))
          AND NOT EXISTS (
            SELECT 1 FROM public.tax_filing_case_email_pending_reference pending
            WHERE pending.mailbox=s.mailbox AND pending.folder=s.folder AND pending.uid_validity=s.uid_validity
              AND pending.uid<=$7 AND pending.resolved_at IS NULL)`,
      [...tuple(expected), owner, expected.lastUid, next.lastUid, receiptId]);
      return result.rowCount === 1;
    });
  }
  async function release(input: CaseMailboxCursor) {
    const cursor = requireCursor(input);
    return transaction(async connection => {
      await lock(connection);
      // A lost acknowledgment may leave this caller's lastUid stale. Never
      // overwrite progress while clearing its exact owner/generation lease.
      const result = await connection.query(`UPDATE ${table} SET lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
        WHERE mailbox=$1 AND folder=$2 AND uid_validity=$3 AND fencing_generation=$4 AND lease_owner=$5::uuid`,
      [...tuple(cursor), owner]);
      return result.rowCount === 1;
    });
  }
  async function park(input: CaseMailboxCursor, reason: ParkedReason, observedUidValidity?: number) {
    const cursor = requireCursor(input);
    if (reason === 'epoch-changed' ? !validCaseEmailUid(observedUidValidity!) || observedUidValidity === cursor.uidValidity
      : reason !== 'oversize' || observedUidValidity !== undefined) throw new Error('Invalid Case mailbox pause.');
    return transaction(async connection => {
      await lock(connection);
      const result = await connection.query(`UPDATE ${table} SET parked_reason=$7,observed_uid_validity=$8,
        lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
        WHERE mailbox=$1 AND folder=$2 AND uid_validity=$3 AND fencing_generation=$4
          AND lease_owner=$5::uuid AND last_uid=$6 AND enabled AND parked_reason IS NULL
          AND lease_expires_at>clock_timestamp()`, [...tuple(cursor), owner, cursor.lastUid, reason, observedUidValidity ?? null]);
      return result.rowCount === 1;
    });
  }
  const authorizeSource: CaseEmailImportPorts['authorizeSource'] = async (transaction, input: CaseEmailSource, phase) => {
    if (!input || input.mailbox !== scope.mailbox || input.folder !== scope.folder || !validCaseEmailUid(input.uidValidity)
      || !validCaseEmailUid(input.uid) || !generation(input.fencingGeneration) || input.fencingGeneration === 0
      || !['before-preservation', 'before-write', 'before-commit'].includes(phase)) return false;
    const source = Object.freeze({ mailbox: input.mailbox, folder: input.folder, uidValidity: input.uidValidity,
      uid: input.uid, fencingGeneration: input.fencingGeneration });
    const key = JSON.stringify([source.mailbox, source.folder, source.uidValidity, source.uid, source.fencingGeneration]);
    if (phase === 'before-commit' && sourceAdmissions.get(transaction) !== key) return false;
    if (phase !== 'before-commit') {
      const locked = await transaction.execute(sql`SELECT mailbox FROM public.tax_filing_case_email_mailbox
        WHERE mailbox=${scope.mailbox} AND folder=${scope.folder} FOR SHARE`);
      if (locked.rows.length !== 1) { sourceAdmissions.delete(transaction); return false; }
    }
    const { rows } = await transaction.execute(sql`SELECT 1 FROM public.tax_filing_case_email_mailbox
      WHERE mailbox=${scope.mailbox} AND folder=${scope.folder} AND uid_validity=${source.uidValidity}
        AND fencing_generation=${source.fencingGeneration} AND lease_owner=${owner}::uuid
        AND enabled AND parked_reason IS NULL AND lease_expires_at>clock_timestamp()`);
    const permitted = rows.length === 1;
    if (phase === 'before-write' && permitted) sourceAdmissions.set(transaction, key);
    if (phase === 'before-commit' || !permitted) sourceAdmissions.delete(transaction);
    return permitted;
  };
  return Object.freeze({ load, claim, renew, advance, release, park, authorizeSource });
}

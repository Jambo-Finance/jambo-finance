import 'server-only';

import { randomInt, randomUUID } from 'node:crypto';
import { isAPIError } from 'better-auth/api';
import { and, eq, ne, sql } from 'drizzle-orm';
import { generalSupportGuestAccess as accessTable, generalSupportGuestChallenge as challengeTable,
  generalSupportGuestBudget as budgetTable } from '../../database/general-support-access';
import { generalSupportTicket } from '../../database/general-support';
import type { GuestReceipt, GuestStatus, GuestView } from '../../features/general-support/guest-contracts';
import { guestSupportLabels } from '../../features/general-support/guest-labels';
import { getDatabase } from '../database';
import type { GuestTicketProofProvider, SupportTransaction, Ticket } from './contracts';
import { createGeneralSupportServices, readGuestTicketPage } from './tickets';
import { messagePage, verifiedEmail } from './validation';
import { guestCookie, browserNonce, browserDigest, readBrowserNonce, proofHmac, sameDigest, guestPolicy,
  guestFailure, guestObject, guestUuid, guestExpectedBinding, guestNow, guestStatus, requiredGuestStatus,
  activeGuestStatus, assertGuestBinding, createGuestProofProvider, hasCurrentGuestProof, type GuestAccess, type GuestDatabase } from './guest-proof';

export type GuestRequestContext = Readonly<{ origin: string; clientAddress: string }>;
export type GuestProofDelivery = Readonly<{ deliveryId: string; challengeId: string; ticketId: string; guestId: string;
  generation: number; recipientEmail: string; locale: 'en' | 'sw'; origin: string; expiresAt: Date; code: string }>;
export type GuestRequestOptions = { proofKey: string; database?: GuestDatabase;
  armProofDelivery?: (transaction: SupportTransaction) => Promise<void>;
  enqueueProofCode: (transaction: SupportTransaction, delivery: GuestProofDelivery) => Promise<unknown>;
  consumeProofCode?: (transaction: SupportTransaction, challengeId: string) => Promise<unknown>;
  /** Guest delivery composition. Native ticket services own the transaction. */
  ticketServices?: (provider: GuestTicketProofProvider) => ReturnType<typeof createGeneralSupportServices> };
type PrivateResult<Data> = { data: Data; cookie?: string };

function email(value: unknown) {
  if (typeof value !== 'string' || !value.isWellFormed()) guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
  const result = value.trim().toLowerCase();
  if (Buffer.byteLength(result) > 254 || Array.from(result).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
  return result;
}
function publicMessage(message: { id: string; number: string; body: string; author: {
  fullName: string | null; role: 'admin' | 'staff' | 'requester' | 'guest' }; createdAt: string }) {
  return { id: message.id, number: message.number, body: message.body,
    author: { fullName: message.author.fullName, role: message.author.role }, createdAt: message.createdAt };
}
function receipt(value: { ticketId: string; eventId: string; revision: number; action: string; occurredAt: string;
  message?: Parameters<typeof publicMessage>[0] }, status: GuestStatus): GuestReceipt {
  return { ...status, ticketId: value.ticketId, eventId: value.eventId, revision: value.revision,
    action: value.action, occurredAt: value.occurredAt, ...(value.message ? { message: publicMessage(value.message) } : {}) };
}
function publicGuestView(view: Awaited<ReturnType<typeof readGuestTicketPage>>, status: GuestStatus): GuestView {
  return { ...status, ticket: { id: view.ticket.id, subject: view.ticket.subject, status: view.ticket.status,
    ...(view.ticket.issue ? { issue: view.ticket.issue } : {}),
    revision: view.ticket.revision, requester: { fullName: null, role: 'guest' },
    assignee: view.ticket.assignee ? { fullName: view.ticket.assignee.fullName, role: view.ticket.assignee.role } : null,
    createdAt: view.ticket.createdAt, updatedAt: view.ticket.updatedAt, resolvedAt: view.ticket.resolvedAt },
    messages: view.messages.map(publicMessage), nextAfter: view.nextAfter };
}

export function createGuestRequestServices(options: GuestRequestOptions) {
  proofHmac(options.proofKey, 'configuration', 'validate');
  const enqueueProofCode = options.enqueueProofCode, consumeProofCode = options.consumeProofCode;
  if (typeof enqueueProofCode !== 'function' || typeof consumeProofCode !== 'function') guestFailure('GENERAL_GUEST_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  const database = options.database ?? getDatabase();
  const ticketServices = (provider: GuestTicketProofProvider) => options.ticketServices?.(provider) ?? createGeneralSupportServices({ guestProof: provider });
  const codeDigest = (id: string, code: string) => proofHmac(options.proofKey, 'code', `${id}:${code}`);
  const attemptDigest = (id: string, requestId: string, code: string) => proofHmac(options.proofKey, 'attempt', `${id}:${requestId}:${code}`);
  async function guarded<Result>(work: () => Promise<Result>): Promise<Result> {
    try { return await work(); } catch (error) {
      if (isAPIError(error)) {
        if (error.body?.code?.startsWith('GENERAL_GUEST_')) throw error;
        guestFailure(error.statusCode === 400 ? 'GENERAL_GUEST_INVALID_INPUT' : error.statusCode === 409
          ? 'GENERAL_GUEST_CONTEXT_CHANGED' : error.statusCode === 403 || error.statusCode === 401
            ? 'GENERAL_GUEST_ACCESS_REQUIRED' : 'GENERAL_GUEST_UNAVAILABLE', error.statusCode === 400 ? 'BAD_REQUEST'
              : error.statusCode === 409 ? 'CONFLICT' : error.statusCode === 401 || error.statusCode === 403 ? 'FORBIDDEN' : 'SERVICE_UNAVAILABLE');
      }
      const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code ?? (error as { code?: string })?.code;
      if (code && ['40001', '40P01', '55P03', '23505'].includes(code)) guestFailure('GENERAL_GUEST_CONTEXT_CHANGED', 'CONFLICT');
      guestFailure('GENERAL_GUEST_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
    }
  }
  async function budget(transaction: SupportTransaction, kind: 'challenge' | 'verify', recipient: string, address: string, now: Date) {
    const caps = kind === 'challenge' ? [guestPolicy.challengeEmailBudget, guestPolicy.challengeClientBudget, guestPolicy.challengeGlobalBudget]
      : [guestPolicy.verifyEmailBudget, guestPolicy.verifyClientBudget, guestPolicy.verifyGlobalBudget];
    const rows = [['email', recipient], ['client', address], ['global', 'global']].map(([scope, value], index) => ({
      key: proofHmac(options.proofKey, 'budget', `${kind}:${scope}:${value}`), maximum: caps[index],
    }));
    const resets = sql`date_trunc('milliseconds', ${budgetTable.windowStartedAt}) + ${guestPolicy.budgetWindowSeconds}::integer * interval '1 second' <= excluded.window_started_at`;
    const maximum = sql`CASE ${budgetTable.key} ${sql.join(rows.map(row => sql`WHEN ${row.key} THEN ${row.maximum}::integer`), sql` `)} ELSE 0 END`;
    const keys = sql.join(rows.map(({ key }) => sql`(${key}::text)`), sql`, `);
    // A capped row is locked but absent from RETURNING. Throw inside the
    // transaction so the other budget increments roll back with the request.
    const charged = await transaction.insert(budgetTable)
      .select(sql`SELECT budget.key, ${now.toISOString()}::timestamptz, 1
        FROM (VALUES ${keys}) AS budget(key) ORDER BY budget.key COLLATE "C"`)
      .onConflictDoUpdate({ target: budgetTable.key, set: {
        count: sql`CASE WHEN ${resets} THEN 1 ELSE ${budgetTable.count} + 1 END`,
        windowStartedAt: sql`CASE WHEN ${resets} THEN excluded.window_started_at ELSE ${budgetTable.windowStartedAt} END`,
      }, setWhere: sql`(${resets}) OR ${budgetTable.count} < (${maximum})` })
      .returning({ key: budgetTable.key });
    if (charged.length !== rows.length) guestFailure('GENERAL_GUEST_RATE_LIMITED', 'TOO_MANY_REQUESTS');
  }
  async function candidate(headers: Headers, origin: string) {
    const nonce = readBrowserNonce(headers, origin);
    if (!nonce) return undefined;
    const digest = browserDigest(nonce);
    const [access] = await database.select().from(accessTable).where(and(eq(accessTable.browserDigest, digest), ne(accessTable.state, 'closed')));
    return access ? { access, digest, nonce } : undefined;
  }
  async function locked<Result>(planned: NonNullable<Awaited<ReturnType<typeof candidate>>>, write: boolean,
    work: (transaction: SupportTransaction, access: GuestAccess, ticket?: Ticket) => Promise<Result>, includeThread = false) {
    return database.transaction(async transaction => {
      await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
      // Every proof writer and consumer takes ticket before proof. A new-ticket
      // reservation may have no ticket row yet; never invent a placeholder case.
      const ticketScope = eq(generalSupportTicket.id, planned.access.ticketId), strength = write ? 'update' : 'share';
      let ticket: Ticket | undefined;
      if (includeThread) {
        [ticket] = await transaction.select().from(generalSupportTicket).where(ticketScope).for(strength);
      } else {
        await transaction.select({ id: generalSupportTicket.id }).from(generalSupportTicket).where(ticketScope).for(strength);
      }
      const [access] = await transaction.select().from(accessTable).where(and(eq(accessTable.id, planned.access.id),
        eq(accessTable.browserDigest, planned.digest))).for(strength);
      if (!access || access.ticketId !== planned.access.ticketId) guestFailure('GENERAL_GUEST_CONTEXT_CHANGED', 'CONFLICT');
      return work(transaction, access, ticket);
    });
  }
  return {
    async status(headers: Headers, value: unknown, context: GuestRequestContext): Promise<PrivateResult<GuestStatus | GuestView>> {
      const input = guestObject(value, ['ticketId', 'challengeRequestId', 'includeThread']);
      const ticketId = input.ticketId === undefined ? undefined : guestUuid(input.ticketId);
      const challengeRequestId = input.challengeRequestId === undefined ? undefined : guestUuid(input.challengeRequestId);
      const includeThread = input.includeThread;
      if (includeThread !== undefined && (includeThread !== true || !ticketId || challengeRequestId)) {
        guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
      }
      return guarded(async () => {
        const planned = await candidate(headers, context.origin);
        if (!planned) return { data: requiredGuestStatus(new Date()),
          ...(!challengeRequestId ? { cookie: guestCookie(context.origin, browserNonce()) } : {}) };
        return locked(planned, false, async (transaction, access, ticket) => {
          const now = await guestNow(transaction);
          if (challengeRequestId && (access.existingTicket !== Boolean(ticketId) || (ticketId && access.ticketId !== ticketId))) {
            return { data: requiredGuestStatus(now) };
          }
          if (includeThread && ticket && access.ticketId === ticketId && access.guestId === planned.access.guestId
            && hasCurrentGuestProof(access, now)) {
            if (ticket.requesterGuestId !== access.guestId) return { data: activeGuestStatus(access, now, false) };
            verifiedEmail(access.email);
            const view = await readGuestTicketPage({ transaction, ticket }, messagePage({}));
            // Both rows remain locked. Time can still expire during the page read.
            const finalNow = await guestNow(transaction);
            if (hasCurrentGuestProof(access, finalNow)) {
              return { data: publicGuestView(view, activeGuestStatus(access, finalNow, true)) };
            }
            return { data: requiredGuestStatus(finalNow), cookie: guestCookie(context.origin, browserNonce()) };
          }
          const data = await guestStatus(transaction, access, now, challengeRequestId);
          // A lookup after a lost response must preserve the nonce of an in-flight challenge.
          return { data, ...(!challengeRequestId && data.state === 'required' ? { cookie: guestCookie(context.origin, browserNonce()) } : {}) };
        }, includeThread === true && ticketId === planned.access.ticketId);
      });
    },
    async challenge(headers: Headers, value: unknown, context: GuestRequestContext): Promise<PrivateResult<GuestStatus>> {
      const input = guestObject(value, ['email', 'ticketId', 'requestId', 'locale']);
      const recipient = email(input.email), requestedTicketId = input.ticketId === undefined ? undefined : guestUuid(input.ticketId), requestId = guestUuid(input.requestId);
      if (input.locale !== 'en' && input.locale !== 'sw') guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
      const locale = input.locale;
      return guarded(async () => {
        const nonce = readBrowserNonce(headers, context.origin);
        if (!nonce) guestFailure('GENERAL_GUEST_BROWSER_REQUIRED');
        const digest = browserDigest(nonce), planned = await candidate(headers, context.origin);
        const issue = async (transaction: SupportTransaction, previous?: GuestAccess): Promise<PrivateResult<GuestStatus>> => {
          const now = await guestNow(transaction);
          if (previous && (previous.state !== 'pending' || previous.email !== recipient
            || previous.existingTicket !== Boolean(requestedTicketId) || (requestedTicketId && requestedTicketId !== previous.ticketId))) guestFailure('GENERAL_GUEST_CONTEXT_CHANGED', 'CONFLICT');
          if (previous) {
            const [replay] = await transaction.select().from(challengeTable).where(and(eq(challengeTable.accessId, previous.id), eq(challengeTable.requestId, requestId)));
            if (replay) {
              if (replay.generation !== previous.challengeGeneration || replay.supersededAt || replay.consumedAt) guestFailure('GENERAL_GUEST_CHALLENGE_CHANGED', 'CONFLICT');
              return { data: await guestStatus(transaction, previous, now) };
            }
            const [current] = await transaction.select().from(challengeTable).where(and(eq(challengeTable.accessId, previous.id), eq(challengeTable.generation, previous.challengeGeneration)));
            if (current && current.createdAt.getTime() + guestPolicy.resendSeconds * 1000 > now.getTime()) guestFailure('GENERAL_GUEST_RATE_LIMITED', 'TOO_MANY_REQUESTS');
            if (previous.challengeGeneration >= 2147483646) guestFailure('GENERAL_GUEST_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
          }
          await budget(transaction, 'challenge', recipient, context.clientAddress, now);
          let access = previous, eligible = true;
          if (!access) {
            let ticketId: string = randomUUID(), guestId: string = randomUUID();
            if (requestedTicketId) {
              ticketId = requestedTicketId;
              const [ticket] = await transaction.select().from(generalSupportTicket).where(eq(generalSupportTicket.id, ticketId)).for('share');
              eligible = Boolean(ticket && ticket.requesterUserId === null && ticket.requesterGuestId
                && ticket.requesterEmail.toLowerCase() === recipient);
              if (eligible) guestId = ticket!.requesterGuestId!;
            }
            [access] = await transaction.insert(accessTable).values({ ticketId, guestId, email: recipient, browserDigest: digest,
              existingTicket: Boolean(requestedTicketId), createdAt: now, updatedAt: now }).returning();
          } else {
            const [old] = await transaction.select().from(challengeTable).where(and(eq(challengeTable.accessId, access.id), eq(challengeTable.generation, access.challengeGeneration)));
            eligible = old?.eligible === true;
            await transaction.update(challengeTable).set({ supersededAt: now }).where(and(eq(challengeTable.accessId, access.id), eq(challengeTable.generation, access.challengeGeneration)));
            [access] = await transaction.update(accessTable).set({ challengeGeneration: access.challengeGeneration + 1, updatedAt: now })
              .where(eq(accessTable.id, access.id)).returning();
          }
          const id = randomUUID(), code = randomInt(0, 1_000_000).toString().padStart(6, '0'), expiresAt = new Date(now.getTime() + guestPolicy.codeSeconds * 1000);
          await transaction.insert(challengeTable).values({ id, accessId: access.id, generation: access.challengeGeneration,
            recipientEmail: recipient, codeDigest: codeDigest(id, code), eligible, requestId, expiresAt, createdAt: now });
          // The worker acknowledgement must have the same failure behavior for
          // ineligible existing-ticket requests. Only eligible requests enqueue.
          // Only this pre-send failure proves that this attempt cannot queue
          // mail. Keep enqueue and commit failures on the uncertain path.
          try { await options.armProofDelivery?.(transaction); }
          catch { guestFailure('GENERAL_GUEST_CODE_NOT_QUEUED', 'SERVICE_UNAVAILABLE'); }
          if (eligible) await enqueueProofCode(transaction, { deliveryId: randomUUID(), challengeId: id, ticketId: access.ticketId,
            guestId: access.guestId, generation: access.challengeGeneration, recipientEmail: recipient, locale, origin: context.origin, expiresAt, code });
          return { data: await guestStatus(transaction, access, now) };
        };
        if (planned) return locked(planned, true, issue);
        return database.transaction(async transaction => {
          await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
          // Lock an existing destination before inserting its first proof row.
          if (requestedTicketId) await transaction.select({ id: generalSupportTicket.id }).from(generalSupportTicket)
            .where(eq(generalSupportTicket.id, requestedTicketId)).for('share');
          return issue(transaction);
        });
      });
    },
    async verify(headers: Headers, value: unknown, context: GuestRequestContext): Promise<PrivateResult<GuestStatus>> {
      const input = guestObject(value, ['challengeId', 'code', 'requestId']), challengeId = guestUuid(input.challengeId), requestId = guestUuid(input.requestId);
      if (typeof input.code !== 'string' || !/^[0-9]{6}$/.test(input.code)) guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
      const code = input.code;
      return guarded(async () => {
        const planned = await candidate(headers, context.origin);
        if (!planned) guestFailure('GENERAL_GUEST_BROWSER_REQUIRED');
        const result = await locked(planned, true, async (transaction, access) => {
          const [challenge] = await transaction.select().from(challengeTable).where(and(eq(challengeTable.id, challengeId), eq(challengeTable.accessId, access.id))).for('update');
          const now = await guestNow(transaction), digest = attemptDigest(challengeId, requestId, code);
          if (!challenge || challenge.generation !== access.challengeGeneration || challenge.supersededAt) return { rejected: 'GENERAL_GUEST_CHALLENGE_CHANGED' as const };
          if (challenge.consumedAt) {
            if (access.state === 'verified' && access.expiresAt && access.expiresAt > now && challenge.verifiedRequestId === requestId
              && challenge.verifiedRequestDigest && sameDigest(challenge.verifiedRequestDigest, digest)) return { data: await guestStatus(transaction, access, now) };
            return { rejected: 'GENERAL_GUEST_CODE_INVALID' as const };
          }
          if (access.state !== 'pending') return { rejected: 'GENERAL_GUEST_ACCESS_REQUIRED' as const };
          if (challenge.expiresAt <= now) return { rejected: 'GENERAL_GUEST_CODE_EXPIRED' as const };
          if (challenge.attempts >= guestPolicy.wrongAttempts) return { rejected: 'GENERAL_GUEST_CODE_EXHAUSTED' as const };
          if (challenge.lastAttemptRequestId === requestId) return { rejected: sameDigest(challenge.lastAttemptDigest ?? '', digest)
            ? 'GENERAL_GUEST_CODE_INVALID' as const : 'GENERAL_GUEST_CHALLENGE_CHANGED' as const };
          await budget(transaction, 'verify', access.email, context.clientAddress, now);
          if (!challenge.eligible || !sameDigest(challenge.codeDigest, codeDigest(challengeId, code))) {
            await transaction.update(challengeTable).set({ attempts: challenge.attempts + 1, lastAttemptRequestId: requestId, lastAttemptDigest: digest })
              .where(eq(challengeTable.id, challenge.id));
            return { rejected: challenge.attempts + 1 >= guestPolicy.wrongAttempts ? 'GENERAL_GUEST_CODE_EXHAUSTED' as const : 'GENERAL_GUEST_CODE_INVALID' as const };
          }
          if (access.revision >= 2147483646) guestFailure('GENERAL_GUEST_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
          await transaction.update(challengeTable).set({ consumedAt: now, verifiedRequestId: requestId, verifiedRequestDigest: digest }).where(eq(challengeTable.id, challenge.id));
          const [verified] = await transaction.update(accessTable).set({ state: 'verified', revision: access.revision + 1,
            verifiedAt: now, expiresAt: new Date(now.getTime() + guestPolicy.accessSeconds * 1000), updatedAt: now }).where(eq(accessTable.id, access.id)).returning();
          await consumeProofCode(transaction, challenge.id);
          // A slow transaction cannot redeem a code past its challenge deadline.
          const finalNow = await guestNow(transaction);
          if (challenge.expiresAt <= finalNow) guestFailure('GENERAL_GUEST_CODE_EXPIRED');
          return { data: await guestStatus(transaction, verified, finalNow) };
        });
        // Wrong-guess counters and their budgets must commit, not roll back with
        // an APIError. Only then return the safe public rejection.
        if (result.rejected) guestFailure(result.rejected, result.rejected === 'GENERAL_GUEST_CHALLENGE_CHANGED' ? 'CONFLICT' : 'BAD_REQUEST');
        return { data: result.data, cookie: guestCookie(context.origin, planned.nonce,
          Math.ceil((Date.parse(result.data.binding!.expiresAt) - Date.parse(result.data.serverNow)) / 1000)) };
      });
    },
    async close(headers: Headers, value: unknown, context: GuestRequestContext): Promise<PrivateResult<GuestStatus>> {
      const input = guestObject(value, ['requestId', 'expectedBinding']); guestUuid(input.requestId);
      const expected = input.expectedBinding === null ? null : guestExpectedBinding(input.expectedBinding);
      return guarded(async () => {
        const planned = await candidate(headers, context.origin);
        if (!planned) return { data: requiredGuestStatus(new Date()), cookie: guestCookie(context.origin, '', 0) };
        return locked(planned, true, async (transaction, access) => {
          if (access.state === 'verified') { if (!expected) guestFailure('GENERAL_GUEST_CONTEXT_CHANGED', 'CONFLICT'); assertGuestBinding(access, expected); }
          else if (expected) guestFailure('GENERAL_GUEST_CONTEXT_CHANGED', 'CONFLICT');
          const now = await guestNow(transaction);
          await transaction.update(accessTable).set({ state: 'closed', closedAt: now, updatedAt: now,
            revision: access.revision + 1 }).where(eq(accessTable.id, access.id));
          await transaction.update(challengeTable).set({ supersededAt: now }).where(and(eq(challengeTable.accessId, access.id), eq(challengeTable.generation, access.challengeGeneration)));
          return { data: requiredGuestStatus(now), cookie: guestCookie(context.origin, '', 0) };
        });
      });
    },
    async create(headers: Headers, value: unknown, context: GuestRequestContext): Promise<PrivateResult<GuestReceipt>> {
      const input = guestObject(value, ['subject', 'body', 'requestId', 'expectedBinding', 'issue', 'category']), expected = guestExpectedBinding(input.expectedBinding);
      const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
      const recovery = subject === guestSupportLabels.en.lostAuthenticator || subject === guestSupportLabels.sw.lostAuthenticator;
      if (input.issue !== (recovery ? 'lostAuthenticator' : undefined)) guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
      return guarded(async () => {
        const proof = createGuestProofProvider(database, context.origin, expected);
        const result = await ticketServices(proof.provider).createGuestTicket(headers,
          { subject: input.subject, body: input.body, requestId: input.requestId,
            ...(input.category === undefined ? {} : { category: input.category }) }, recovery ? 'lostAuthenticator' : undefined);
        return { data: receipt(result, proof.status()) };
      });
    },
    async read(headers: Headers, value: unknown, context: GuestRequestContext): Promise<PrivateResult<GuestView>> {
      const input = guestObject(value, ['ticketId', 'after', 'limit']);
      return guarded(async () => {
        const proof = createGuestProofProvider(database, context.origin);
        const view = await ticketServices(proof.provider).readGuestTicket(headers, input);
        return { data: publicGuestView(view, proof.status()) };
      });
    },
    async reply(headers: Headers, value: unknown, context: GuestRequestContext): Promise<PrivateResult<GuestReceipt>> {
      const input = guestObject(value, ['ticketId', 'body', 'requestId', 'expectedBinding']), expected = guestExpectedBinding(input.expectedBinding);
      return guarded(async () => {
        const proof = createGuestProofProvider(database, context.origin, expected);
        const result = await ticketServices(proof.provider).replyAsGuest(headers,
          { ticketId: input.ticketId, body: input.body, requestId: input.requestId });
        return { data: receipt(result, proof.status()) };
      });
    },
    async reopen(headers: Headers, value: unknown, context: GuestRequestContext): Promise<PrivateResult<GuestReceipt>> {
      const input = guestObject(value, ['ticketId', 'expectedRevision', 'requestId', 'expectedBinding']), expected = guestExpectedBinding(input.expectedBinding);
      return guarded(async () => {
        const proof = createGuestProofProvider(database, context.origin, expected);
        const result = await ticketServices(proof.provider).reopenGuestTicket(headers,
          { ticketId: input.ticketId, expectedRevision: input.expectedRevision, requestId: input.requestId });
        return { data: receipt(result, proof.status()) };
      });
    },
  };
}

export type GuestRequestServices = ReturnType<typeof createGuestRequestServices>;

import 'server-only';

import { once } from 'node:events';
import { chmod, lstat, realpath, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { requireMailWakeSocketPath } from '@jambo-finance/mail/wake';
import type { JointReplacementRuntime } from '../tax-filing-cases/intake-document-runtime';
import type { ProtectedNoticeReadPolicies } from '../tax-filing-cases/protected-notice-read';

const requestLimit = 256;
const responseLimit = 2_048;
const readDeadlineMs = 5_000;
const unavailable = '{"ok":false}\n';
type ReadNotice = (input: unknown, signal: AbortSignal) => Promise<string | null>;

async function removeStaleListener(path: string, owner: number) {
  const socketFile = await lstat(path);
  if (!socketFile.isSocket() || socketFile.uid !== owner || (socketFile.mode & 0o077) !== 0) {
    throw new Error('Protected notice socket path is in use.');
  }
  const closed = await new Promise<boolean>(resolve => {
    const probe = createConnection(path);
    function finish(stale: boolean) { probe.destroy(); resolve(stale); }
    probe.setTimeout(1_000, () => finish(false));
    probe.once('connect', () => finish(false));
    probe.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED'));
  });
  if (!closed) throw new Error('Protected notice socket already has a listener.');
  const current = await lstat(path);
  if (current.dev !== socketFile.dev || current.ino !== socketFile.ino) {
    throw new Error('Protected notice socket changed during startup.');
  }
  await unlink(path);
}

/** The Web-owned directory and socket authenticate the permitted local
 * processes. The domain read also verifies the current delivery attempt. */
export async function listenForProtectedNoticeReader(path: string, read: ReadNotice) {
  requireMailWakeSocketPath(path);
  const owner = process.geteuid?.();
  const parent = dirname(path);
  const directory = await lstat(parent);
  if (owner === undefined || !directory.isDirectory() || directory.uid !== owner
    || (directory.mode & 0o077) !== 0 || await realpath(parent) !== parent) {
    throw new Error('Protected notice socket directory must be private and Web-owned.');
  }

  const connections = new Set<Socket>();
  const server = createServer(socket => {
    connections.add(socket);
    const abort = new AbortController();
    const deadline = setTimeout(() => socket.destroy(), readDeadlineMs);
    let request = Buffer.alloc(0);
    let accepted = false;
    socket.on('error', () => socket.destroy());
    socket.once('end', () => socket.destroy());
    socket.once('close', () => {
      clearTimeout(deadline);
      connections.delete(socket);
      abort.abort();
    });
    socket.on('data', (chunk: Buffer) => {
      if (accepted || request.length + chunk.length > requestLimit) {
        socket.destroy();
        return;
      }
      request = Buffer.concat([request, chunk]);
      const end = request.indexOf(10);
      if (end < 0) return;
      accepted = true;
      let input: unknown;
      try {
        if (end !== request.length - 1) throw new Error('Expected one request.');
        input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.subarray(0, end)));
      } catch {
        socket.end(unavailable);
        return;
      }
      void Promise.resolve().then(() => read(input, abort.signal)).then(href => {
        if (abort.signal.aborted || socket.destroyed) return;
        const response = `${JSON.stringify({ ok: true, href })}\n`;
        socket.end(Buffer.byteLength(response) <= responseLimit ? response : unavailable);
      }, () => {
        if (!socket.destroyed) socket.end(unavailable);
      });
    });
  });
  server.maxConnections = 128;

  const close = () => {
    for (const socket of connections) socket.destroy();
    return new Promise<void>((resolve, reject) => {
      server.close(error => { if (error) reject(error); else resolve(); });
    });
  };
  async function listen() {
    const listening = once(server, 'listening');
    server.listen(path);
    await listening;
  }
  try { await listen(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    await removeStaleListener(path, owner);
    await listen();
  }
  try { await chmod(path, 0o600); }
  catch (error) { await close(); throw error; }
  server.unref();
  return { close };
}

export async function startConfiguredProtectedNoticeReader(path: string) {
  if (path === process.env.MAIL_WAKE_SOCKET_PATH) throw new Error('Protected notices require a separate socket.');
  return listenForProtectedNoticeReader(path, await getConfiguredProtectedNoticeRead(
    process.env.JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED === 'true', process.env.JAMBO_REVIEW_READY_MAIL_ENABLED === 'true',
  ));
}

export async function getConfiguredProtectedNoticeRead(documentRequestEnabled: boolean, reviewReadyEnabled: boolean,
  jointReplacement?: JointReplacementRuntime): Promise<ReadNotice> {
  const { getAuthenticationOrigin } = await import('../../configuration/authentication-access');
  const origin = getAuthenticationOrigin();
  if (!origin) throw new Error('Authorized Web notice policy unavailable.');
  const { getReviewedReturnRuntime } = await import('../tax-filing-cases/reviewed-return-handler');
  const reviewedReturn = await getReviewedReturnRuntime(origin);
  const reviewReady = reviewedReturn?.policy.deployment ? { origin, policy: reviewedReturn.policy } : undefined;
  let documentRequest: ProtectedNoticeReadPolicies['documentRequest'];
  if (documentRequestEnabled) {
    const { getOrdinaryPrivateFileRequestPolicy } = await import('../tax-filing-cases/private-file-requests');
    documentRequest = await getOrdinaryPrivateFileRequestPolicy(origin);
    if (!documentRequest) throw new Error('Authorized Web document request policy unavailable.');
  }
  // A file-request switch alone cannot authorize a correction to a saved submission.
  const replacementNeeded = jointReplacement && { origin, jointReplacement };
  if (!reviewReady && (reviewReadyEnabled || !documentRequest && !replacementNeeded)) {
    throw new Error('Authorized Web notice policy unavailable.');
  }
  const { readProtectedNoticeLink } = await import('../tax-filing-cases/protected-notice-read');
  const policies = { reviewReady, documentRequest, replacementNeeded };
  return (input, signal) => {
    if (!input || typeof input !== 'object' || !('kind' in input)
      || !(input.kind === 'review-ready' && reviewReady || input.kind === 'document-request' && documentRequest
        || input.kind === 'replacement-needed' && replacementNeeded)) {
      throw new Error('Protected notice policy unavailable for this kind.');
    }
    return readProtectedNoticeLink(input, policies, signal);
  };
}

import { once } from 'node:events';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { dirname } from 'node:path';
import type { MailWorkerSnapshot } from '@jambo-finance/mail/wake';

const requestLimit = 128;
const requestTimeout = 1000;

async function removeStaleSocket(path: string, uid: number) {
  const found = await lstat(path);
  if (!found.isSocket() || found.uid !== uid) throw new Error('Mail worker socket path is in use.');
  const unavailable = await new Promise<boolean>(resolve => {
    const probe = createConnection(path);
    const finish = (stale: boolean) => { probe.destroy(); resolve(stale); };
    probe.setTimeout(requestTimeout, () => finish(false));
    probe.once('connect', () => finish(false));
    probe.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED'));
  });
  if (!unavailable) throw new Error('Mail worker socket already has a listener.');
  const current = await lstat(path);
  if (current.dev !== found.dev || current.ino !== found.ino) throw new Error('Mail worker socket changed during startup.');
  await unlink(path);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close(error => { if (error) reject(error); else resolve(); });
  });
}

export async function listenForMailWake(path: string, arm: () => boolean, snapshot: () => MailWorkerSnapshot) {
  const uid = process.geteuid?.();
  const directory = await lstat(dirname(path));
  if (uid === undefined || !directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error('Mail worker socket directory must be private and owned by the worker.');
  }
  const server = createServer(socket => {
    let pending = Buffer.alloc(0);
    const deadline = setTimeout(() => socket.destroy(), requestTimeout);
    socket.once('close', () => clearTimeout(deadline));
    socket.on('error', () => socket.destroy());
    const reply = (value: object) => socket.end(`${JSON.stringify(value)}\n`);
    socket.on('data', chunk => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (pending.length + bytes.length > requestLimit) { socket.destroy(); return; }
      pending = Buffer.concat([pending, bytes]);
      const newline = pending.indexOf(10);
      if (newline < 0) return;
      socket.pause();
      let request: unknown;
      try { request = JSON.parse(pending.toString('utf8', 0, newline)); }
      catch { reply({ ok: false }); return; }
      if (newline !== pending.length - 1 || !request || typeof request !== 'object' || Array.isArray(request)
        || Object.keys(request).length !== 1 || !('operation' in request)) {
        reply({ ok: false });
        return;
      }
      if (request.operation === 'status') reply({ ok: true, snapshot: snapshot() });
      else if (request.operation === 'arm') reply({ ok: arm() });
      else reply({ ok: false });
    });
  });
  server.maxConnections = 128;
  const listen = async () => {
    const listening = once(server, 'listening');
    server.listen(path);
    await listening;
  };
  try { await listen(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    await removeStaleSocket(path, uid);
    await listen();
  }
  try { await chmod(path, 0o600); }
  catch (error) { await closeServer(server); throw error; }
  return { close: () => closeServer(server) };
}

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const socketPath = process.env.CASE_NOTICE_READER_SOCKET_PATH;
    if (socketPath === undefined) return;
    const { startConfiguredProtectedNoticeReader } = await import('./server/mail-worker/protected-notice-listener');
    const listener = await startConfiguredProtectedNoticeReader(socketPath);
    process.once('exit', () => { void listener.close().catch(() => undefined); });
  }
}

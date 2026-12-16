import 'server-only';

import { createRecordedZeptoMailFeedbackHandler } from '@jambo-finance/mail/zeptomail-feedback';
import { Pool } from 'pg';

function feedbackDatabaseUrl(value: string | undefined, development: boolean): string {
  if (!value) throw new Error('Missing ZeptoMail feedback database settings');
  const url = new URL(value);
  const parameters = url.searchParams;
  if (url.protocol !== 'postgresql:' || !url.hostname || !url.username || url.pathname.length <= 1 || url.hash) {
    throw new Error('Invalid ZeptoMail feedback database settings');
  }
  const sslModes = parameters.getAll('sslmode');
  const channelBinding = parameters.getAll('channel_binding');
  const keys = [...parameters.keys()];
  if (sslModes.length === 1 && sslModes[0] === 'verify-full'
    && channelBinding.length <= 1 && channelBinding.every(value => value === 'require')
    && keys.every(key => key === 'sslmode' || key === 'channel_binding')) return value;

  const socket = parameters.getAll('host');
  if (development && url.hostname === 'localhost' && !url.password && socket.length === 1
    && socket[0].startsWith('/') && sslModes.length === 1 && sslModes[0] === 'disable'
    && keys.every(key => key === 'host' || key === 'sslmode')) return value;

  throw new Error('ZeptoMail feedback requires a verified TLS connection or a local development socket');
}

function createReceiver(environment: NodeJS.ProcessEnv) {
  const enabled = environment.ZEPTOMAIL_FEEDBACK_ENABLED;
  if (enabled === undefined || enabled === 'false') return null;
  if (enabled !== 'true') throw new Error('Invalid ZeptoMail feedback switch');

  const agentKey = environment.ZEPTOMAIL_FEEDBACK_AGENT_KEY ?? '';
  const signingSecret = environment.ZEPTOMAIL_FEEDBACK_SIGNING_KEY ?? '';
  const connectionString = feedbackDatabaseUrl(
    environment.ZEPTOMAIL_FEEDBACK_DATABASE_URL,
    environment.NODE_ENV === 'development',
  );
  let pool: Pool | undefined;
  return createRecordedZeptoMailFeedbackHandler({ agentKey, signingSecret }, (text, values) => {
    if (!pool) {
      pool = new Pool({ connectionString, application_name: 'jambo_finance_zeptomail_feedback',
        enableChannelBinding: true, max: 2,
        connectionTimeoutMillis: 5_000, statement_timeout: 5_000, query_timeout: 6_000 });
      pool.on('error', () => console.error('ZeptoMail feedback database connection failed'));
    }
    return pool.query(text, values);
  });
}

let receiver: ReturnType<typeof createReceiver> | undefined;

export async function handleZeptoMailFeedback(request: Request): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    if (receiver === undefined) receiver = createReceiver(process.env);
    return receiver ? await receiver(request) : new Response(null, { status: 404, headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

import { isIP } from 'node:net';
import { URL } from 'node:url';

/**
 * Match a credential-free target to the runtime settings without opening a connection.
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} authOrigin The origin admitted by the caller's transport checks.
 * @returns {'not-selected' | 'ready' | 'unavailable'}
 */
export function readCustomerReleaseTargetStatus(env, authOrigin) {
  const selected = env.JAMBO_CUSTOMER_RELEASE_TARGET;
  if (selected === undefined) return 'not-selected';
  const databaseUrl = env.DATABASE_URL;
  if (env.NODE_ENV !== 'production' || !selected || selected.length > 2048 || !databaseUrl
    || !authOrigin || authOrigin !== env.BETTER_AUTH_URL
    || env.JAMBO_LOCAL_AUTH_ENABLED !== undefined
    || env.JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN !== undefined
    || env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined) return 'unavailable';

  try {
    const origin = new URL(authOrigin);
    if (origin.protocol !== 'https:' || origin.origin !== authOrigin
      || origin.hostname.endsWith('.ngrok-free.dev')) return 'unavailable';

    /** @type {unknown} */
    const target = JSON.parse(selected);
    if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).length !== 5
      || !('authOrigin' in target && 'databaseHost' in target && 'databasePort' in target
        && 'databaseName' in target && 'databaseRole' in target)) return 'unavailable';

    const database = new URL(databaseUrl);
    const databaseRole = decodeURIComponent(database.username);
    const databaseName = database.pathname.slice(1);
    const databaseHost = database.hostname.toLowerCase();
    const databasePort = Number(database.port || '5432');
    const parameters = database.searchParams;
    const channelBinding = parameters.getAll('channel_binding');
    // Do not let DSN query settings override the matched target or TLS mode.
    if (!['postgresql:', 'postgres:'].includes(database.protocol) || !database.password || database.hash || databasePort < 1
      || (!database.port && env.PGPORT !== undefined)
      || isIP(databaseHost) || databaseHost.endsWith('.localhost') || databaseHost.length > 253
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(databaseHost)
      || !/^[a-z_][a-z0-9_]{0,62}$/.test(databaseName) || !/^[a-z_][a-z0-9_]{0,62}$/.test(databaseRole)
      || [...parameters.keys()].some(key => key !== 'sslmode' && key !== 'channel_binding')
      || parameters.getAll('sslmode').length !== 1 || parameters.get('sslmode') !== 'verify-full'
      || channelBinding.length > 1 || channelBinding.length === 1 && channelBinding[0] !== 'require') return 'unavailable';

    return target.authOrigin === authOrigin && target.databaseHost === databaseHost
      && target.databasePort === databasePort && target.databaseName === databaseName
      && target.databaseRole === databaseRole ? 'ready' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

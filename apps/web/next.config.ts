import path from 'node:path';
import { isIP } from 'node:net';
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { getLocalAuthenticationOrigin } from './src/configuration/authentication-access';

const withNextIntl = createNextIntlPlugin('./src/localization/request.ts');
const developmentOrigins = [
  '127.0.0.1',
  '192.168.1.94',
  'nondistortive-aleah-unsafely.ngrok-free.dev',
];

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(__dirname, '../..'),
  // The one-shot runtime checker uses the same installed server dependencies.
  serverExternalPackages: ['pg', '@aws-sdk/client-sesv2'],
  outputFileTracingIncludes: {
    '/api/auth/*': ['node_modules/pg', 'node_modules/@aws-sdk/client-sesv2'],
  },
  redirects() {
    const origin = getLocalAuthenticationOrigin();
    if (!origin) return [];
    const canonical = new URL(origin);
    const tunnelEnabled = canonical.protocol === 'https:';
    // Origin admission already validated the required upstream in tunnel mode.
    const port = tunnelEnabled ? new URL(process.env.JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN!).port : canonical.port;
    const localAliases = tunnelEnabled ? ['localhost', '127.0.0.1', '[::1]',
      ...developmentOrigins.filter(hostname => isIP(hostname) === 4
        && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(hostname)),
    ].map(hostname => hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
      : '127\\.0\\.0\\.1|\\[::1\\]';
    return [{
      source: '/:locale(en|sw)/:page(register|verify-email|sign-in|challenge|forgot-password|reset-password|setup-authenticator|recovery-codes|setup-passkey|setup-complete|replace-authenticator)',
      has: [{ type: 'header' as const, key: 'host', value: `(?:${localAliases}):${port}` }],
      destination: `${origin}/:locale/:page`,
      permanent: false,
    }];
  },
  allowedDevOrigins: developmentOrigins,
  images: {
    formats: ['image/avif', 'image/webp'],
    qualities: [75, 90, 95, 100],
  },
};

export default withNextIntl(config);

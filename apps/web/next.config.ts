import path from 'node:path';
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { getLocalAuthenticationOrigin } from './src/configuration/local-authentication';

const withNextIntl = createNextIntlPlugin('./src/localization/request.ts');

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(__dirname, '../..'),
  redirects() {
    const origin = getLocalAuthenticationOrigin();
    if (!origin) return [];
    const port = new URL(origin).port;
    return [{
      source: '/:locale(en|sw)/:page(register|verify-email|sign-in|challenge|setup-authenticator|recovery-codes|setup-passkey|setup-complete)',
      has: [{ type: 'header' as const, key: 'host', value: `(?:127\\.0\\.0\\.1|\\[::1\\]):${port}` }],
      destination: `${origin}/:locale/:page`,
      permanent: false,
    }];
  },
  allowedDevOrigins: [
    '127.0.0.1',
    '192.168.1.94',
    'nondistortive-aleah-unsafely.ngrok-free.dev',
  ],
  images: {
    formats: ['image/avif', 'image/webp'],
    qualities: [75, 90, 95, 100],
  },
};

export default withNextIntl(config);

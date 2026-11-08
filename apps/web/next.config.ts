import path from 'node:path';
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/localization/request.ts');

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(__dirname, '../..'),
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

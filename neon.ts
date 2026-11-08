import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  // PostgreSQL is already present on every Neon branch. Jambo Finance keeps
  // its existing self-hosted Better Auth inside Next.js.
  auth: false,
});

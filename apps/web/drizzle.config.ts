import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: [
    './src/database/authentication.ts',
    './src/database/session-references.ts',
    './src/database/staff.ts',
    './src/database/filing-requests.ts',
    './src/database/conversations.ts',
    './src/database/audit.ts',
  ],
  out: './migrations',
});

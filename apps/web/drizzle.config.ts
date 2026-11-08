import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: [
    './src/database/authentication.ts',
    './src/database/session-references.ts',
    './src/database/sign-in-policy.ts',
    './src/database/staff.ts',
    './src/database/tax-filing-cases.ts',
    './src/database/conversations.ts',
    './src/database/audit.ts',
  ],
  out: './migrations',
});

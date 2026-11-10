import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: [
    './src/database/authentication.ts',
    './src/database/session-references.ts',
    './src/database/sign-in-policy.ts',
    './src/database/staff-access.ts',
    './src/database/tax-filing-cases.ts',
    './src/database/tax-filing-case-messages.ts',
    './src/database/audit-events.ts',
    './src/database/staff-workspace.ts',
    './src/database/tax-filing-case-intake.ts',
  ],
  out: './migrations',
});

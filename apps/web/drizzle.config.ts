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
    './src/database/staff-push-subscriptions.ts',
    './src/database/tax-filing-case-intake.ts',
    './src/database/general-support.ts',
    './src/database/general-support-claims.ts',
    './src/database/general-support-access.ts',
    './src/database/general-support-notifications.ts',
    './src/database/general-support-staff-notices.ts',
    './src/database/tax-filing-case-notifications.ts',
    '../../packages/mail/src/delivery-schema.ts',
  ],
  out: './migrations',
});

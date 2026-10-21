import { defineConfig } from 'drizzle-kit';
import schemaConfiguration from './drizzle.config';

const migrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL?.trim();

if (!migrationDatabaseUrl) {
  throw new Error('MIGRATION_DATABASE_URL must be set for database migrations.');
}

export default defineConfig({
  ...schemaConfiguration,
  dbCredentials: {
    url: migrationDatabaseUrl,
  },
});

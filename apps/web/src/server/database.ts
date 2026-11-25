import 'server-only';

import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as authenticationSchema from '../database/authentication';

function createDatabase() {
  const connectionString = process.env.DATABASE_URL;

  if (!connectionString?.trim()) {
    throw new Error('DATABASE_URL is required for database access.');
  }

  const pool = new Pool({
    connectionString,
    enableChannelBinding: true,
    max: 10,
    idleTimeoutMillis: 180_000,
    connectionTimeoutMillis: 5_000,
  });

  pool.on('error', (error: NodeJS.ErrnoException) => {
    console.error('PostgreSQL idle connection error:', error.code ?? 'UNKNOWN');
  });

  return drizzle({ client: pool, schema: authenticationSchema });
}

type Database = ReturnType<typeof createDatabase>;

const databaseGlobal = globalThis as typeof globalThis & {
  jamboFinanceDatabase?: Database;
};

let database: Database | undefined;

export function getDatabase(): Database {
  if (process.env.NODE_ENV === 'development') {
    databaseGlobal.jamboFinanceDatabase ??= createDatabase();

    return databaseGlobal.jamboFinanceDatabase;
  }

  database ??= createDatabase();

  return database;
}

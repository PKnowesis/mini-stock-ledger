import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

// Runs once before the test files: makes sure the schema is up to date,
// so `pnpm test` works right after `pnpm db:up`.
export default async function setup() {
  const pool = new pg.Pool({
    connectionString:
      process.env.DATABASE_URL ?? 'postgres://ledger:ledger@localhost:54329/ledger',
  });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await pool.end();
}

import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

const DEFAULT_URL = 'postgres://ledger:ledger@localhost:54329/ledger';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? DEFAULT_URL,
});

export const db = drizzle(pool, { schema });

export type Db = typeof db;
// The transaction handle passed to db.transaction(async (tx) => ...).
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

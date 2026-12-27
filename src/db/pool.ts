import pg from 'pg';
import { config } from '../config.js';
import { schema } from './schema.js';

pg.types.setTypeParser(1700, Number); // numeric -> number
pg.types.setTypeParser(20, Number);   // int8 -> number

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPool,
  ssl: config.dbSsl ? { rejectUnauthorized: false } : undefined,
});
pool.on('error', (err) => console.error('idle postgres client error', err.message));

export type Db = pg.Pool | pg.PoolClient;

/** Runs fn in a transaction. Retries the rare deadlock / serialization abort. */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>, retries = 2): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err.code === '40P01' || err.code === '40001') && attempt < retries) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function migrate() {
  const client = await pool.connect();
  try {
    // advisory lock so several instances booting together do not race on DDL
    await client.query('SELECT pg_advisory_lock(727272)');
    await client.query(schema);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727272)').catch(() => {});
    client.release();
  }
}

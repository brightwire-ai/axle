import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { log } from './log.js';

const here = dirname(fileURLToPath(import.meta.url));

export function createPool(dbConfig) {
  const ssl = dbConfig.sslCaPath
    ? { rejectUnauthorized: true, ca: readFileSync(dbConfig.sslCaPath, 'utf8') } // verify-full (hostname checked by tls)
    : { rejectUnauthorized: false }; // sslmode=require
  const pool = new pg.Pool({
    host: dbConfig.host,
    port: dbConfig.port,
    user: dbConfig.user,
    password: dbConfig.password,
    database: dbConfig.database,
    ssl,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: 'axle-control-api',
  });
  pool.on('error', (err) => log.error('pg pool error', { error: err.message }));
  return pool;
}

export async function migrate(pool) {
  const sql = readFileSync(join(here, 'schema.sql'), 'utf8');
  await pool.query(sql);
}

export async function waitForDb(pool, { attempts = 30, delayMs = 2000 } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      lastErr = err;
      log.warn('database not ready', { attempt: i, error: err.message });
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

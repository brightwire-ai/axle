import { readFile } from 'node:fs/promises';
import { databasePool } from './runtime-config.mjs';

const pool = await databasePool();
const conn = await pool.connect();
try {
  await conn.query('BEGIN');
  await conn.query("SELECT pg_advisory_xact_lock(hashtextextended('axle-mail-migrations', 0))");
  await conn.query('CREATE TABLE IF NOT EXISTS outlook_schema_versions (version text PRIMARY KEY)');
  for (const name of ['001-outlook-reply.sql', '002-outlook-inbound.sql']) {
    if (
      (await conn.query('SELECT version FROM outlook_schema_versions WHERE version = $1', [name]))
        .rowCount
    )
      continue;
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    await conn.query(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
    await conn.query('INSERT INTO outlook_schema_versions VALUES ($1)', [name]);
  }
  await conn.query('COMMIT');
} catch (error) {
  await conn.query('ROLLBACK');
  throw error;
} finally {
  conn.release();
  await pool.end();
}

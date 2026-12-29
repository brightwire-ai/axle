import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { log } from './log.js';

const here = dirname(fileURLToPath(import.meta.url));

const ACTIVE_SUBAGENT = new Set(['queued', 'dispatched', 'running']);
const SEAT_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS directives_active_subagent_seat_idx
  ON directives (slug, (params->>'agent'))
  WHERE type = 'run-subagent'
    AND status IN ('queued', 'dispatched', 'running')
    AND params->>'agent' IS NOT NULL`;
const CARD_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS directives_active_subagent_card_idx
  ON directives (slug, (params->>'cardId'))
  WHERE type = 'run-subagent'
    AND status IN ('queued', 'dispatched', 'running')
    AND params->>'cardId' IS NOT NULL`;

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

function paramsOf(row) {
  if (!row?.params) return {};
  if (typeof row.params === 'string') {
    try {
      return JSON.parse(row.params);
    } catch {
      return {};
    }
  }
  return row.params;
}

function newerThan(a, b) {
  const aTime = new Date(a.created_at).getTime();
  const bTime = new Date(b.created_at).getTime();
  if (aTime !== bTime) return aTime > bTime;
  return String(a.id) > String(b.id);
}

function duplicateOlderRows(rows) {
  const open = rows.filter((row) => ACTIVE_SUBAGENT.has(row.status));
  const drop = new Map();
  for (const row of open) {
    const params = paramsOf(row);
    const agent = params.agent ? String(params.agent) : '';
    const cardId = params.cardId ? String(params.cardId) : '';
    const newer = open.some((other) => {
      if (other.id === row.id || other.slug !== row.slug) return false;
      const otherParams = paramsOf(other);
      const sameSeat = agent && String(otherParams.agent || '') === agent;
      const sameCard = cardId && String(otherParams.cardId || '') === cardId;
      return (sameSeat || sameCard) && newerThan(other, row);
    });
    if (newer) drop.set(row.id, row);
  }
  return [...drop.values()];
}

/**
 * Cancel or fence older duplicate active sub-agent rows, then mark them failed.
 * A dispatched or running row is cancelled while it is still active so the
 * sidecar can abort the gateway turn. Queued rows are cancelled the same way
 * before they are deactivated.
 */
export async function deactivateDuplicateActiveSubagents(pool, { cancelExecution = null } = {}) {
  const exists = await pool.query(`SELECT to_regclass('public.directives') AS name`);
  if (!exists.rows[0]?.name) return [];
  const { rows } = await pool.query(
    `SELECT id, slug, status, params, result, created_at
       FROM directives
      WHERE type = 'run-subagent'
        AND status IN ('queued', 'dispatched', 'running')`,
  );
  const older = duplicateOlderRows(rows);
  const cancelled = [];
  for (const row of older) {
    if (typeof cancelExecution === 'function') await cancelExecution(row);
    const fence = {
      error: 'duplicate active sub-agent run cancelled at upgrade',
      cancelled: true,
      fenced: true,
    };
    await pool.query(
      `UPDATE directives
          SET result = COALESCE(result, '{}'::jsonb) || $2::jsonb,
              params = COALESCE(params, '{}'::jsonb) || '{"cancelRequested":true}'::jsonb
        WHERE id = $1
          AND status IN ('queued', 'dispatched', 'running')`,
      [row.id, JSON.stringify(fence)],
    );
    await pool.query(
      `UPDATE directives
          SET status = 'failed',
              completed_at = COALESCE(completed_at, now()),
              result = COALESCE(result, '{}'::jsonb) || $2::jsonb
        WHERE id = $1
          AND status IN ('queued', 'dispatched', 'running')`,
      [
        row.id,
        JSON.stringify({
          error: 'duplicate active sub-agent run deactivated at upgrade',
          cancelled: true,
          fenced: true,
        }),
      ],
    );
    cancelled.push(row.id);
  }
  return cancelled;
}

export async function migrate(pool, opts = {}) {
  const sql = readFileSync(join(here, 'schema.sql'), 'utf8');
  await pool.query(sql);
  await deactivateDuplicateActiveSubagents(pool, opts);
  const exists = await pool.query(`SELECT to_regclass('public.directives') AS name`);
  if (exists.rows[0]?.name) {
    await pool.query(SEAT_INDEX);
    await pool.query(CARD_INDEX);
  }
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

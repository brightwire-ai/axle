// Schema migration for card-level active runner uniqueness. The default suite
// asserts the SQL order. Set ADMISSION_TEST_DATABASE_URL to a throwaway Postgres
// to run the real migrate() path, including pre-existing duplicates and NULL roots.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/db.js';

const realDbUrl = () => process.env.ADMISSION_TEST_DATABASE_URL || '';

test('schema.sql deduplicates active card runners before the COALESCE unique index', () => {
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  const dedupAt = sql.indexOf('UPDATE runners r');
  const backfillAt = sql.indexOf(
    'UPDATE runners SET root_card_id = card_id WHERE root_card_id IS NULL AND card_id IS NOT NULL',
  );
  const idxAt = sql.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS runners_active_card_idx');
  assert.ok(dedupAt > 0 && backfillAt > dedupAt, 'active-card dedup must precede root backfill');
  assert.ok(idxAt > backfillAt, 'unique index must follow backfill');
  assert.match(
    sql,
    /CREATE UNIQUE INDEX IF NOT EXISTS runners_active_card_idx\s+ON runners \(slug, \(COALESCE\(root_card_id, card_id\)\)\)/,
  );
  assert.match(sql, /runners_assign_root_card_id_trg/);
  const dirDedupAt = sql.indexOf('UPDATE directives d');
  const dirIdxAt = sql.indexOf(
    'CREATE UNIQUE INDEX IF NOT EXISTS directives_active_subagent_card_idx',
  );
  assert.ok(dirDedupAt > 0 && dirIdxAt > dirDedupAt, 'subagent dedup must precede unique index');
});

test('real database: migrate survives pre-existing duplicate active cards and covers NULL root_card_id', {
  skip: realDbUrl() ? false : 'set ADMISSION_TEST_DATABASE_URL to a throwaway Postgres to run this',
}, async () => {
  const url = realDbUrl();
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const slug = `dm${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const cardId = String(Date.now());
  try {
    await migrate(pool);
    await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, [slug]);

    await pool.query(`DROP TRIGGER IF EXISTS runners_assign_root_card_id_trg ON runners`);
    await pool.query(`DROP INDEX IF EXISTS runners_active_card_idx`);
    await pool.query(`DROP INDEX IF EXISTS runners_active_lease_idx`);

    const insertActive = async (id, branch, root) => {
      await pool.query(
        `INSERT INTO runners (id, slug, requester, repo, base, branch, title, body, task, reason, status, card_id, root_card_id)
           VALUES ($1,$2,'hub-agent:engineering','example-org/sample-repo','main',$3,'t','{}','{}','r','running',$4,$5)`,
        [id, slug, branch, cardId, root],
      );
    };
    await insertActive(`r-${slug}-a`, `card/${cardId}-a`, null);
    await insertActive(`r-${slug}-b`, `card/${cardId}-b`, null);

    await migrate(pool);

    const active = await pool.query(
      `SELECT id, status, root_card_id FROM runners WHERE slug = $1 AND card_id = $2 AND status IN ('queued','running','partial') ORDER BY id`,
      [slug, cardId],
    );
    assert.equal(active.rows.length, 1, 'migration keeps one active runner per card lineage');
    assert.equal(active.rows[0].root_card_id, cardId);

    const idx = await pool.query(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'runners_active_card_idx'`,
    );
    assert.match(idx.rows[0].indexdef, /COALESCE\(root_card_id, card_id\)/);

    await pool.query(`DROP TRIGGER IF EXISTS runners_assign_root_card_id_trg ON runners`);
    await assert.rejects(
      pool.query(
        `INSERT INTO runners (id, slug, requester, repo, base, branch, title, body, task, reason, status, card_id, root_card_id)
           VALUES ($1,$2,'hub-agent:engineering','example-org/sample-repo','main',$3,'t','{}','{}','r','queued',$4,NULL)`,
        [`r-${slug}-old`, slug, `card/${cardId}-old`, cardId],
      ),
      (err) => err.code === '23505',
    );

    await migrate(pool);
    const restarted = await pool.query(
      `SELECT count(*)::int AS n FROM runners WHERE slug = $1 AND status IN ('queued','running','partial')`,
      [slug],
    );
    assert.equal(restarted.rows[0].n, 1, 'later migrate() does not crash on remaining active rows');
  } finally {
    await pool.end();
  }
});

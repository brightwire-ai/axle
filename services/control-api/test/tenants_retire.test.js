import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Tenants } from '../src/tenants.js';

// Minimal tenants table: enough SQL for upsert, the retire UPDATE and list().
class TenantPool {
  constructor(rows = []) {
    this.rows = rows.map((r) => ({ status: 'active', source: 'roster', ...r }));
  }
  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT INTO tenants')) {
      const [slug, , , , , status, , , source] = args;
      const row = this.rows.find((r) => r.slug === slug);
      if (row) Object.assign(row, { status, source });
      else this.rows.push({ slug, status, source });
      return { rows: [] };
    }
    if (s.startsWith("UPDATE tenants SET status = 'decommissioned'")) {
      const keep = new Set(args[0]);
      let n = 0;
      for (const r of this.rows) {
        if (r.source === 'roster' && r.status !== 'decommissioned' && !keep.has(r.slug)) {
          r.status = 'decommissioned';
          n++;
        }
      }
      return { rows: [], rowCount: n };
    }
    if (s.startsWith('SELECT slug')) {
      const live = s.includes("WHERE status <> 'decommissioned'");
      return {
        rows: this.rows
          .filter((r) => !live || r.status !== 'decommissioned')
          .sort((a, b) => a.slug.localeCompare(b.slug)),
      };
    }
    throw new Error(`unexpected sql: ${s}`);
  }
}

function roster(text) {
  const dir = mkdtempSync(join(tmpdir(), 'roster-'));
  const path = join(dir, 'roster.yaml');
  writeFileSync(path, text);
  return path;
}

test('seedFromRoster retires roster tenants that left the roster; list() hides them', async () => {
  const pool = new TenantPool([
    { slug: 'canary' },
    { slug: 'acme' },
    { slug: 'drill', source: 'api' },
  ]);
  const tenants = new Tenants(pool);
  await tenants.seedFromRoster(roster('order:\n  - acme\n  - beta\n'));
  assert.equal(pool.rows.find((r) => r.slug === 'canary').status, 'decommissioned');
  assert.equal(
    pool.rows.find((r) => r.slug === 'drill').status,
    'active',
    'api-sourced rows are left alone',
  );
  assert.deepEqual(
    (await tenants.list()).map((t) => t.slug),
    ['acme', 'beta', 'drill'],
  );
  assert.deepEqual(
    (await tenants.list({ includeRetired: true })).map((t) => t.slug),
    ['acme', 'beta', 'canary', 'drill'],
  );
});

test('re-adding a retired slug reactivates it', async () => {
  const pool = new TenantPool([{ slug: 'canary', status: 'decommissioned' }]);
  await new Tenants(pool).seedFromRoster(roster('order:\n  - canary\n'));
  assert.equal(pool.rows.find((r) => r.slug === 'canary').status, 'active');
});

test('an empty or unreadable roster retires nothing', async () => {
  const pool = new TenantPool([{ slug: 'acme' }]);
  const tenants = new Tenants(pool);
  await tenants.seedFromRoster(roster('soakMinutes: 60\n'));
  await tenants.seedFromRoster('/nonexistent/roster.yaml');
  assert.equal(pool.rows[0].status, 'active');
});

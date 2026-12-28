import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPool } from '../src/db.js';

// Plan unit A5: DB_SSL_CA (chart controlApi.db.sslCa) turns the pool from TLS-unverified
// (Cloud SQL, sslmode=require) into verified TLS against the mounted bundle. pg.Pool is lazy:
// nothing connects here.
const db = {
  host: 'db.example.test',
  port: 5432,
  user: 'control_api',
  password: 'pw',
  database: 'control_api',
};

test('without a CA the pool keeps TLS on without verification', async () => {
  const pool = createPool({ ...db, sslCaPath: '' });
  assert.deepEqual(pool.options.ssl, { rejectUnauthorized: false });
  await pool.end();
});

test('with DB_SSL_CA the pool verifies against that bundle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-ca-'));
  const ca = '-----BEGIN CERTIFICATE-----\nMIIBsample\n-----END CERTIFICATE-----\n';
  writeFileSync(join(dir, 'ca.crt'), ca);
  try {
    const pool = createPool({ ...db, sslCaPath: join(dir, 'ca.crt') });
    assert.equal(pool.options.ssl.rejectUnauthorized, true);
    assert.equal(pool.options.ssl.ca, ca);
    assert.equal(
      pool.options.ssl.checkServerIdentity,
      undefined,
      'default hostname check stays on',
    );
    await pool.end();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

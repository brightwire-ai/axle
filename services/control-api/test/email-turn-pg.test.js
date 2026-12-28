// Set EMAIL_TURN_TEST_SOCKET to a local disposable PostgreSQL socket directory.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { enqueueEmailTurn } from '../src/email-turn.js';

const socket = process.env.EMAIL_TURN_TEST_SOCKET;
test('concurrent notification retries create one directive and audit record; an audit error rolls back', {
  skip: !socket,
}, async () => {
  assert.ok(socket.startsWith('/'), 'test needs a local socket directory');
  const { Pool } = (await import('pg')).default;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const schema = 'email_test_' + randomUUID().replaceAll('-', '');
  const connection = { host: socket, database: 'postgres' };
  const admin = new Pool(connection);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const pool = new Pool({ ...connection, options: '-c search_path=' + schema });
  try {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    await admin.query('CREATE SCHEMA ' + schema);
    const ddl = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
    const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS directives (');
    const end = ddl.indexOf('CREATE TABLE IF NOT EXISTS model_auth_status (', start);
    assert.ok(start >= 0 && end > start);
    await pool.query('CREATE TABLE tenants (slug text PRIMARY KEY)');
    await pool.query(ddl.slice(start, end));
    await pool.query("INSERT INTO tenants VALUES ('example'), ('other')");
    await pool.query('CREATE TABLE admissions (event text, subject text)');
    const audit = {
      append: async (record, client) =>
        client.query('INSERT INTO admissions VALUES ($1,$2)', [record.event, record.subject]),
    };
    const send = (id, turn = { message: 'test' }, slug = 'example', stream = audit) =>
      enqueueEmailTurn(pool, stream, slug, id, turn, 'service-account:worker');
    const results = await Promise.all(Array.from({ length: 20 }, () => send('inbound-1')));
    assert.equal(results.filter((row) => row.created).length, 1);
    assert.equal((await pool.query('SELECT * FROM admissions')).rowCount, 1);
    await assert.rejects(send('inbound-1', { message: 'changed' }), { status: 409 });
    await assert.rejects(send('inbound-1', { message: 'test' }, 'other'), { status: 409 });
    await pool.query("UPDATE directives SET status='done' WHERE id='inbound-1'");
    assert.deepEqual(await send('inbound-1'), { created: false, status: 'done' });
    await assert.rejects(
      send('inbound-2', { message: 'test' }, 'example', {
        append: async () => {
          throw new Error('audit failure');
        },
      }),
      /audit failure/,
    );
    assert.equal((await pool.query("SELECT id FROM directives WHERE id='inbound-2'")).rowCount, 0);
  } finally {
    await pool.end();
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});

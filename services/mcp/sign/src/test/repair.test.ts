import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { replaceDraft, sha256 } from '../repair.js';

async function fixture() {
  const doc = await PDFDocument.create();
  doc.addPage();
  return Buffer.from(await doc.save());
}
function db(status = 'DRAFT', fields: object[] = []) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const calls: { sql: string; args: any[] }[] = [];
  const tx = {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    query: async (sql: string, args: any[] = []) => {
      calls.push({ sql, args });
      if (sql.startsWith('SELECT id, status')) return { rows: [{ id: 'envelope-2', status }] };
      if (sql.includes('FROM "EnvelopeItem"'))
        return { rows: [{ id: 'item-2', documentDataId: 'data-2' }] };
      if (sql.includes('FROM "Field"')) return { rows: fields };
      return { rows: [] };
    },
    release() {},
  };
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  return { calls, pool: { connect: async () => tx } as any };
}
test('draft repair stores exact binary bytes, verifies actual download, preserves fields/recipients and old objects', async () => {
  const bytes = await fixture();
  const { pool, calls } = db();
  let saved: Buffer | undefined;
  let authorized = false;
  const result = await replaceDraft(
    pool,
    {
      put: async (_key, b) => {
        assert.equal(authorized, true);
        saved = b;
      },
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      get: async () => saved!,
    },
    2,
    bytes,
    sha256(bytes),
    async () => {
      authorized = true;
    },
  );
  assert.equal(result.hashMatch, true);
  assert.equal(result.uploadedSha256, sha256(bytes));
  assert.ok(calls.some((c) => c.sql.includes('FOR UPDATE')));
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(calls.at(-1)!.sql, 'COMMIT');
  assert.ok(calls.some((c) => c.sql.includes('UPDATE "DocumentData"') && c.args[1] === 'data-2'));
  assert.ok(!calls.some((c) => /DELETE|UPDATE "Recipient"|UPDATE "Field"/.test(c.sql)));
  assert.ok(!JSON.stringify(calls).includes(bytes.toString('base64')));
});
test('source mismatch, corrupt storage, non-draft, access denial and invalidated fields fail closed', async () => {
  const bytes = await fixture();
  let puts = 0;
  const store = {
    put: async () => {
      puts++;
    },
    get: async () => Buffer.from('corrupted'),
  };
  const a = db();
  await assert.rejects(
    replaceDraft(a.pool, store, 2, bytes, '0'.repeat(64), async () => {}),
    /SOURCE_HASH_MISMATCH/,
  );
  assert.equal(a.calls.length, 0);
  await assert.rejects(
    replaceDraft(a.pool, store, 2, bytes, sha256(bytes), async () => {
      throw new Error('access denied');
    }),
  );
  assert.equal(a.calls.length, 0);
  for (const f of [db('PENDING'), db('DRAFT', [{ id: 3 }])]) {
    await assert.rejects(replaceDraft(f.pool, store, 2, bytes, sha256(bytes), async () => {}));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(f.calls.at(-1)!.sql, 'ROLLBACK');
    assert.ok(!f.calls.some((c) => c.sql.startsWith('UPDATE')));
  }
  assert.equal(puts, 0);
  await assert.rejects(
    replaceDraft(a.pool, store, 2, bytes, sha256(bytes), async () => {}),
    /UPLOAD_HASH_MISMATCH/,
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(a.calls.at(-1)!.sql, 'ROLLBACK');
  assert.ok(!a.calls.some((c) => c.sql.startsWith('UPDATE')));
});

test('draft endpoint refuses unsigned and cross-tenant identities before touching storage', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { repairApp } = await import('../repair.js');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const app = repairApp(
    {
      SIGN_REPAIR_TENANT: 'brightwire',
      AXLE_TENANT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    },
    {
      connect: async () => {
        throw new Error('must not connect');
      },
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    } as any,
    {
      put: async () => {
        throw new Error('must not put');
      },
      get: async () => {
        throw new Error('must not get');
      },
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const address = server.address() as any;
  const ts = String(Date.now()),
    reqId = 'test-repair';
  const sig = sign(null, Buffer.from(`another\nmain\n${reqId}\n${ts}`), privateKey).toString(
    'base64url',
  );
  try {
    for (const headers of [
      { 'x-axle-tenant': 'brightwire' },
      {
        'x-axle-tenant': 'another',
        'x-axle-persona': 'main',
        'x-axle-request-id': reqId,
        'x-axle-tenant-signature': `v2.${ts}.${sig}`,
      },
    ]) {
      const r = await fetch(`http://127.0.0.1:${address.port}/draft/2/pdf`, {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/pdf',
          'x-source-sha256': 'a'.repeat(64),
        } as Record<string, string>,
        body: '%PDF-1.7',
      });
      assert.equal(r.status, 401);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('database mode round-trips binary PDF through BYTES_64 and keeps the prior source row', async () => {
  const bytes = await fixture();
  for (const corrupt of [false, true]) {
    let stored = '';
    let pointed = false;
    const calls: string[] = [];
    const tx = {
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      async query(sql: string, a: any[] = []) {
        calls.push(sql);
        if (sql.startsWith('SELECT id, status')) return { rows: [{ id: 'env', status: 'DRAFT' }] };
        if (sql.includes('FROM "EnvelopeItem"'))
          return { rows: [{ id: 'item', title: 'Garrett', documentDataId: 'old-source' }] };
        if (sql.includes('FROM "Field"')) return { rows: [] };
        if (sql.startsWith('INSERT INTO "DocumentData"')) {
          stored = corrupt ? 'Y29ycnVwdA==' : a[1];
          assert.notEqual(a[0], 'old-source');
        }
        if (sql.startsWith('SELECT type'))
          return { rows: [{ type: 'BYTES_64', data: stored, initialData: stored }] };
        if (sql.startsWith('UPDATE "EnvelopeItem"')) pointed = true;
        return { rows: [] };
      },
      release() {},
    };
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const pool = { connect: async () => tx } as any;
    const store = {
      put: async () => {
        throw Error('database mode must not use S3');
      },
      get: async () => {
        throw Error('database mode must not use S3');
      },
    };
    const run = replaceDraft(pool, store, 2, bytes, sha256(bytes), async () => {}, 'database');
    if (corrupt) {
      await assert.rejects(run, /UPLOAD_HASH_MISMATCH/);
      assert.equal(pointed, false);
      assert.equal(calls.at(-1), 'ROLLBACK');
    } else {
      const result = await run;
      assert.equal(result.hashMatch, true);
      assert.equal(result.uploadedSha256, sha256(bytes));
      assert.deepEqual(Buffer.from(stored, 'base64'), bytes);
      assert.equal(pointed, true);
      assert.equal(calls.at(-1), 'COMMIT');
    }
    assert.ok(!calls.some((c) => c.startsWith('DELETE') || c.startsWith('UPDATE "DocumentData"')));
  }
});

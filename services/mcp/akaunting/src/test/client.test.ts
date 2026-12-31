/** Akaunting REST client: tenant Basic auth, Host/company headers, routing, fail-closed errors. */

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { getDocument, listAccounts } from '../akaunting.js';

type Seen = {
  url: string;
  method: string;
  authorization: string;
  host: string;
  company: string;
};

async function withAkaunting(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({
      url: req.url ?? '',
      method: req.method ?? '',
      authorization: String(req.headers.authorization ?? ''),
      host: String(req.headers.host ?? ''),
      company: String(req.headers['x-company'] ?? ''),
    });
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    seen,
    close: () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function basic(email: string, pass: string): string {
  return `Basic ${Buffer.from(`${email}:${pass}`).toString('base64')}`;
}

test('list and get use that tenant Basic auth, Host, and company headers', async () => {
  const fake = await withAkaunting((req, res) => {
    res.setHeader('content-type', 'application/json');
    if ((req.url ?? '').startsWith('/api/documents/42')) {
      res.end(JSON.stringify({ data: { id: 42, document_number: 'INV-42' } }));
      return;
    }
    res.end(JSON.stringify({ data: [{ id: 7, name: 'Ops' }] }));
  });
  const creds = {
    slug: 'alpha',
    apiUrl: `http://127.0.0.1:${fake.port}`,
    host: 'alpha-books.example.test',
    email: 'api@alpha.example.test',
    pass: 'pw-alpha',
    company: '3',
  };
  try {
    const rows = await listAccounts(creds, { limit: 10 });
    const doc = await getDocument(creds, 42, 'invoice');
    assert.equal(rows[0]?.id, 7);
    assert.equal(doc.id, 42);
    assert.equal(fake.seen.length, 2);
    for (const call of fake.seen) {
      assert.equal(call.method, 'GET');
      assert.equal(call.authorization, basic(creds.email, creds.pass));
      assert.equal(call.host, 'alpha-books.example.test');
      assert.equal(call.company, '3');
      assert.doesNotMatch(call.url, /pw-alpha/);
    }
    assert.match(fake.seen[0]?.url ?? '', /^\/api\/accounts\?/);
    assert.match(fake.seen[0]?.url ?? '', /limit=10/);
    assert.match(fake.seen[1]?.url ?? '', /^\/api\/documents\/42\?/);
    assert.match(fake.seen[1]?.url ?? '', /search=type%3Ainvoice/);
  } finally {
    await fake.close();
  }
});

test('each tenant call sends only that tenant password', async () => {
  const fake = await withAkaunting((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [] }));
  });
  const alpha = {
    slug: 'alpha',
    apiUrl: `http://127.0.0.1:${fake.port}`,
    host: 'alpha-books.example.test',
    email: 'api@alpha.example.test',
    pass: 'pw-alpha',
    company: '1',
  };
  const beta = {
    slug: 'beta',
    apiUrl: `http://127.0.0.1:${fake.port}`,
    host: 'beta-books.example.test',
    email: 'api@beta.example.test',
    pass: 'pw-beta',
    company: '2',
  };
  try {
    await listAccounts(alpha);
    await listAccounts(beta);
    assert.equal(fake.seen[0]?.authorization, basic(alpha.email, alpha.pass));
    assert.equal(fake.seen[1]?.authorization, basic(beta.email, beta.pass));
    assert.equal(fake.seen[0]?.company, '1');
    assert.equal(fake.seen[1]?.company, '2');
    assert.notEqual(fake.seen[0]?.authorization, fake.seen[1]?.authorization);
  } finally {
    await fake.close();
  }
});

test('upstream HTTP errors fail closed without echoing the tenant password', async () => {
  const fake = await withAkaunting((_req, res) => {
    res.statusCode = 401;
    res.end('denied');
  });
  const creds = {
    slug: 'alpha',
    apiUrl: `http://127.0.0.1:${fake.port}`,
    host: 'alpha-books.example.test',
    email: 'api@alpha.example.test',
    pass: 'pw-alpha',
    company: '1',
  };
  try {
    await assert.rejects(
      () => listAccounts(creds),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Akaunting HTTP 401 \(alpha\)/);
        assert.doesNotMatch(err.message, /pw-alpha/);
        return true;
      },
    );
  } finally {
    await fake.close();
  }
});

/** Bounded body parsing: overall cap, early signature check, attachment spill. */

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseInboundBody } from '../parse-body.js';
import { computeSignature } from '../signature.js';

const KEY = 'unit-test-signing-key';
const NOW = 1_700_000_000_000;

function multipart(
  fields: Record<string, string>,
  files: { field: string; name: string; type: string; data: Uint8Array }[] = [],
  order: 'fields-first' | 'files-first' = 'fields-first',
): { body: Buffer; contentType: string } {
  const boundary = '----axlebound';
  const chunks: Buffer[] = [];
  const pushFields = () => {
    for (const [k, v] of Object.entries(fields)) {
      chunks.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`),
      );
    }
  };
  const pushFiles = () => {
    for (const f of files) {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`,
        ),
      );
      chunks.push(Buffer.from(f.data));
      chunks.push(Buffer.from('\r\n'));
    }
  };
  if (order === 'files-first') {
    pushFiles();
    pushFields();
  } else {
    pushFields();
    pushFiles();
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe('parseInboundBody', () => {
  let server: Server;
  let base: string;
  let tmp: string;

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'mail-inbound-parse-'));
    server = createServer((req, res) => {
      void parseInboundBody(
        req,
        {
          maxBodyBytes: 64 * 1024,
          maxFileBytes: 32 * 1024,
          maxFiles: 2,
          maxFields: 20,
          maxFieldBytes: 1024,
          tmpDir: tmp,
        },
        { key: KEY, skewSeconds: 300, nowMs: () => NOW },
      ).then((parsed) => {
        res.statusCode = parsed.ok ? 200 : parsed.status;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: parsed.ok,
            fileBytesStored: parsed.fileBytesStored,
            files: parsed.ok ? parsed.files.length : 0,
            leftover: readdirSync(tmp),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('does not store attachment bytes when signature fields fail first', async () => {
    const timestamp = String(Math.floor(NOW / 1000));
    const { body, contentType } = multipart(
      { timestamp, token: 'tok-bad', signature: '00', recipient: 'agents@alpha.example.test' },
      [
        {
          field: 'attachment-1',
          name: 'a.bin',
          type: 'application/octet-stream',
          data: new Uint8Array(4096),
        },
      ],
    );
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: new Uint8Array(body),
    });
    const j = (await res.json()) as {
      ok: boolean;
      fileBytesStored: number;
      files: number;
      leftover: string[];
    };
    assert.equal(res.status, 401);
    assert.equal(j.ok, false);
    assert.equal(j.fileBytesStored, 0);
    assert.equal(j.files, 0);
    assert.deepEqual(j.leftover, []);
  });

  it('returns 401 and writes nothing when a file part arrives before an invalid signature', async () => {
    const timestamp = String(Math.floor(NOW / 1000));
    const { body, contentType } = multipart(
      {
        timestamp,
        token: 'tok-bad-first',
        signature: '00',
        recipient: 'agents@alpha.example.test',
      },
      [
        {
          field: 'attachment-1',
          name: 'a.bin',
          type: 'application/octet-stream',
          data: new Uint8Array(4096),
        },
      ],
      'files-first',
    );
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: new Uint8Array(body),
    });
    const j = (await res.json()) as {
      ok: boolean;
      fileBytesStored: number;
      files: number;
      leftover: string[];
    };
    assert.equal(res.status, 401);
    assert.equal(j.ok, false);
    assert.equal(j.fileBytesStored, 0);
    assert.equal(j.files, 0);
    assert.deepEqual(j.leftover, []);
  });

  it('accepts a valid signature when the file part arrives first', async () => {
    const timestamp = String(Math.floor(NOW / 1000));
    const token = 'tok-ok-first';
    const { body, contentType } = multipart(
      {
        timestamp,
        token,
        signature: computeSignature(KEY, timestamp, token),
        recipient: 'agents@alpha.example.test',
      },
      [
        {
          field: 'attachment-1',
          name: 'a.bin',
          type: 'application/octet-stream',
          data: new Uint8Array(32),
        },
      ],
      'files-first',
    );
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: new Uint8Array(body),
    });
    const j = (await res.json()) as { ok: boolean; files: number; leftover: string[] };
    assert.equal(res.status, 200);
    assert.equal(j.ok, true);
    assert.equal(j.files, 1);
    assert.deepEqual(j.leftover, []);
  });

  it('accepts a valid signature and keeps the attachment', async () => {
    const timestamp = String(Math.floor(NOW / 1000));
    const token = 'tok-ok';
    const { body, contentType } = multipart(
      {
        timestamp,
        token,
        signature: computeSignature(KEY, timestamp, token),
        recipient: 'agents@alpha.example.test',
      },
      [
        {
          field: 'attachment-1',
          name: 'a.bin',
          type: 'application/octet-stream',
          data: new Uint8Array(32),
        },
      ],
    );
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: new Uint8Array(body),
    });
    const j = (await res.json()) as { ok: boolean; files: number; leftover: string[] };
    assert.equal(res.status, 200);
    assert.equal(j.ok, true);
    assert.equal(j.files, 1);
    assert.deepEqual(j.leftover, []);
  });
});

/** Attachment uploads on Azure (plan unit A3): an az:// bucket template lands each file in Blob with the identity token. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AttachmentStore } from '../attachments.js';
// fake-storage.js is a byte-identical copy of tools/objects/node/fake-storage.js (plain JS, types inferred).
import { fakeStorage } from './fake-storage.js';

type Fake = {
  blobEndpoint: string;
  objects: Map<string, { data: Buffer; contentType: string }>;
  requests: { path: string; headers: Record<string, string> }[];
  failNext(n: number, status: number): void;
  close(): Promise<void>;
};

describe('attachments on azure', () => {
  it('uploads to az://<account>/<slug>-docs/<prefix><hash>/<name> and reports that URI; a failure marks the record and invalidates the token', async () => {
    const s = await (fakeStorage as unknown as (o: { token: string }) => Promise<Fake>)({
      token: 'entra-objects',
    });
    let invalidated = 0;
    const identity = {
      token: async () => 'entra-objects',
      invalidate: () => {
        invalidated++;
      },
    } as never;
    try {
      const store = new AttachmentStore({
        bucketTemplate: 'az://stax1hub/{slug}-docs',
        prefix: 'inbound-mail/',
        maxBytes: 1024,
        metadataUrl: '',
        identity,
        blobEndpoint: s.blobEndpoint,
      });
      const [rec] = await store.process('acme', 'h1', [
        {
          filename: 'Q3 report.pdf',
          contentType: 'application/pdf',
          buffer: Buffer.from('%PDF-1.7'),
        },
      ]);
      assert.equal(rec?.uri, 'az://stax1hub/acme-docs/inbound-mail/h1/Q3_report.pdf');
      const stored = s.objects.get('stax1hub/acme-docs/inbound-mail/h1/Q3_report.pdf');
      assert.equal(stored?.data.toString(), '%PDF-1.7');
      assert.equal(stored?.contentType, 'application/pdf');
      assert.ok(
        s.requests.every(
          (r) =>
            r.headers.authorization === 'Bearer entra-objects' &&
            r.headers['x-ms-version'] === '2024-11-04',
        ),
      );
      s.failNext(1, 403);
      const [failed] = await store.process('acme', 'h2', [
        { filename: 'a.pdf', contentType: 'application/pdf', buffer: Buffer.from('x') },
      ]);
      assert.equal(failed?.uploadError, true);
      assert.equal(failed?.uri, undefined);
      assert.equal(invalidated, 1);
      assert.equal(store.bucketFor('acme'), 'az://stax1hub/acme-docs');
    } finally {
      await s.close();
    }
  });
});

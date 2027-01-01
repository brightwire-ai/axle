/**
 * Cloudflare DNS safety unit tests (ported from the legacy hub server; no network).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertWriteRecordType,
  DEFAULT_ALLOWED_WRITE_TYPES,
  DnsSafetyError,
  deleteRecord,
  FORBIDDEN_WRITE_TYPES,
  normalizeZoneId,
  resolveZoneId,
  upsertRecord,
} from '../dns.js';
import type { TenantCreds } from '../tenants.js';

const PIN = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_ZONE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const RECORD_ID = 'cccccccccccccccccccccccccccccccc';

const pinned: TenantCreds = {
  slug: 'alpha',
  apiToken: 'cf-ae',
  zoneId: PIN,
};

const unpinned: TenantCreds = {
  slug: 'beta',
  apiToken: 'cf-bw',
};

describe('normalizeZoneId', () => {
  it('trims whitespace', () => {
    assert.equal(normalizeZoneId('  zone-1  '), 'zone-1');
  });
});

describe('assertWriteRecordType — NS/SOA refuse', () => {
  it('refuses NS always', () => {
    assert.throws(() => assertWriteRecordType('NS'), /Refusing to mutate NS/);
    assert.throws(() => assertWriteRecordType('ns', { force: true }), /Refusing to mutate NS/);
    assert.ok(FORBIDDEN_WRITE_TYPES.has('NS'));
  });

  it('refuses SOA always', () => {
    assert.throws(() => assertWriteRecordType('SOA'), /Refusing to mutate SOA/);
    assert.throws(() => assertWriteRecordType('soa', { force: true }), /Refusing to mutate SOA/);
  });

  it('allows A/AAAA/CNAME/TXT by default', () => {
    for (const t of DEFAULT_ALLOWED_WRITE_TYPES) {
      assert.equal(assertWriteRecordType(t), t);
    }
    assert.equal(assertWriteRecordType('a'), 'A');
    assert.equal(assertWriteRecordType('txt'), 'TXT');
  });

  it('refuses MX unless force=true', () => {
    assert.throws(() => assertWriteRecordType('MX'), /force=true/);
    assert.equal(assertWriteRecordType('MX', { force: true }), 'MX');
  });

  it('refuses other types (e.g. SRV) without allowlist', () => {
    assert.throws(() => assertWriteRecordType('SRV'), /not in the default allowlist/);
  });
});

describe('zone pin', () => {
  it('uses pin when zone_id omitted', () => {
    assert.equal(resolveZoneId(pinned), PIN);
  });

  it('accepts matching requested zone id', () => {
    assert.equal(resolveZoneId(pinned, PIN), PIN);
  });

  it('rejects wrong zone id when pin set', () => {
    assert.throws(
      () => resolveZoneId(pinned, OTHER_ZONE),
      (e: unknown) => {
        assert.ok(e instanceof DnsSafetyError);
        assert.match((e as Error).message, /not allowed for tenant 'alpha'/);
        assert.match((e as Error).message, new RegExp(PIN));
        return true;
      },
    );
  });

  it('requires zone id when no pin', () => {
    assert.throws(() => resolveZoneId(unpinned), /zone_id is required/);
    assert.equal(resolveZoneId(unpinned, OTHER_ZONE), OTHER_ZONE);
  });

  it('rejects a zone id or pin that is not 32 lowercase hex characters', () => {
    assert.throws(() => resolveZoneId(unpinned, 'zone-x'), /zone_id must be a 32-character/);
    assert.throws(
      () => resolveZoneId({ slug: 'alpha', apiToken: 'cf-ae', zoneId: 'zone-ae-pin' }),
      /zone pin must be a 32-character/,
    );
  });
});

describe('upsert/delete safety without calling Cloudflare', () => {
  it('upsert refuses NS without CF call (execute false still validates first)', async () => {
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: 'example.com',
          type: 'NS',
          content: 'ns1.example.com',
          execute: false,
        }),
      /Refusing to mutate NS/,
    );
  });

  it('upsert refuses wrong zone pin without CF call', async () => {
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          zoneId: OTHER_ZONE,
          name: 'www.alpha.com',
          type: 'A',
          content: '1.2.3.4',
          execute: false,
        }),
      /not allowed for tenant/,
    );
  });

  it('upsert with execute:false returns planned record without CF', async () => {
    const result = await upsertRecord(pinned, {
      name: 'probe.alpha.com',
      type: 'TXT',
      content: 'mcp-cf-probe',
      ttl: 60,
      execute: false,
    });
    assert.equal(result.zoneId, PIN);
    assert.equal(result.action, 'plan');
    assert.equal(result.record.type, 'TXT');
    assert.equal(result.record.name, 'probe.alpha.com');
    assert.equal(result.record.proxied, false);
  });

  it('delete requires id or name+type and refuses SOA', async () => {
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: 'alpha.com',
          type: 'SOA',
          content: 'ns1.example.com',
          execute: false,
        }),
      /Refusing to mutate SOA/,
    );

    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          execute: false,
        }),
      /delete requires record_id OR/,
    );
  });

  it('delete with record_id + execute:false does not call CF', async () => {
    const result = await deleteRecord(pinned, {
      recordId: RECORD_ID,
      type: 'TXT',
      execute: false,
    });
    assert.equal(result.recordId, RECORD_ID);
    assert.equal(result.zoneId, PIN);
  });
});

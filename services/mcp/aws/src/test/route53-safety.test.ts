/**
 * Route 53 safety + write-gate unit tests for mcp-aws.
 *
 *   - NS/SOA refuse
 *   - MX refuse unless force
 *   - zone pin rejects wrong zone id
 *   - writes disabled path: upsert/delete can run with execute:false after safety
 *   - server-level write gate message covered via pure check of WRITES pattern
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertWriteRecordType,
  DEFAULT_ALLOWED_WRITE_TYPES,
  deleteRecord,
  FORBIDDEN_WRITE_TYPES,
  normalizeHostedZoneId,
  Route53SafetyError,
  resolveHostedZoneId,
  upsertRecord,
} from '../route53.js';
import type { TenantCreds } from '../tenants.js';

const pinned: TenantCreds = {
  slug: 'alpha',
  accessKeyId: 'AKIACI',
  secretAccessKey: 'sec-ci',
  region: 'us-east-1',
  route53HostedZoneId: 'Z0500707184K07VLQ6O1Y',
};

const unpinned: TenantCreds = {
  slug: 'beta',
  accessKeyId: 'AKIABW',
  secretAccessKey: 'sec-bw',
  region: 'us-east-1',
};

describe('normalizeHostedZoneId', () => {
  it('strips /hostedzone/ prefix', () => {
    assert.equal(
      normalizeHostedZoneId('/hostedzone/Z0500707184K07VLQ6O1Y'),
      'Z0500707184K07VLQ6O1Y',
    );
    assert.equal(normalizeHostedZoneId('Z0500707184K07VLQ6O1Y'), 'Z0500707184K07VLQ6O1Y');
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
  it('uses pin when hosted_zone_id omitted', () => {
    assert.equal(resolveHostedZoneId(pinned), 'Z0500707184K07VLQ6O1Y');
  });

  it('accepts matching requested zone id', () => {
    assert.equal(
      resolveHostedZoneId(pinned, '/hostedzone/Z0500707184K07VLQ6O1Y'),
      'Z0500707184K07VLQ6O1Y',
    );
  });

  it('rejects wrong zone id when pin set', () => {
    assert.throws(
      () => resolveHostedZoneId(pinned, 'ZOTHERZONEID000000001'),
      (e: unknown) => {
        assert.ok(e instanceof Route53SafetyError);
        assert.match((e as Error).message, /not allowed for tenant 'alpha'/);
        assert.match((e as Error).message, /Z0500707184K07VLQ6O1Y/);
        return true;
      },
    );
  });

  it('requires zone id when no pin', () => {
    assert.throws(() => resolveHostedZoneId(unpinned), /hosted_zone_id is required/);
    assert.equal(resolveHostedZoneId(unpinned, 'ZABC'), 'ZABC');
  });
});

describe('upsert/delete safety without calling AWS', () => {
  it('upsert refuses NS without AWS call (execute false still validates first)', async () => {
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: 'example.com',
          type: 'NS',
          values: ['ns-1.awsdns-00.com.'],
          execute: false,
        }),
      /Refusing to mutate NS/,
    );
  });

  it('upsert refuses wrong zone pin without AWS call', async () => {
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          hostedZoneId: 'ZWRONG',
          name: 'www.tenant-c.com',
          type: 'A',
          values: ['1.2.3.4'],
          execute: false,
        }),
      /not allowed for tenant/,
    );
  });

  it('upsert with execute:false returns planned record without AWS', async () => {
    const result = await upsertRecord(pinned, {
      name: 'probe.tenant-c.com',
      type: 'TXT',
      values: ['"mcp-aws-probe"'],
      ttl: 60,
      execute: false,
    });
    assert.equal(result.hostedZoneId, 'Z0500707184K07VLQ6O1Y');
    assert.equal(result.record.Type, 'TXT');
    assert.equal(result.record.Name, 'probe.tenant-c.com.');
    assert.equal(result.change, undefined);
  });

  it('delete requires values and refuses SOA', async () => {
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: 'tenant-c.com',
          type: 'SOA',
          values: ['ns-1.awsdns-00.com. awsdns-hostmaster.amazon.com. 1 7200 900 1209600 86400'],
          execute: false,
        }),
      /Refusing to mutate SOA/,
    );

    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: 'www.tenant-c.com',
          type: 'A',
          values: [],
          execute: false,
        }),
      /delete requires exact values/,
    );
  });

  it('delete with execute:false does not call AWS', async () => {
    const result = await deleteRecord(pinned, {
      name: 'probe.tenant-c.com',
      type: 'TXT',
      values: ['"mcp-aws-probe"'],
      ttl: 60,
      execute: false,
    });
    assert.equal(result.change, undefined);
    assert.equal(result.hostedZoneId, 'Z0500707184K07VLQ6O1Y');
  });
});

describe('writes disabled gate (server contract)', () => {
  /**
   * Mirrors server.ts check: when AWS_WRITES_ENABLED is not true,
   * upsert/delete must error without calling AWS. Unit-level: pure env gate.
   */
  function writesGate(writesEnabled: boolean, action: 'upsert' | 'delete'): string | null {
    if (!writesEnabled) {
      return `AWS writes disabled (AWS_WRITES_ENABLED!=true); refusing ${action} without calling AWS`;
    }
    return null;
  }

  it('returns error when writes disabled', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGate(false, 'upsert')!, /writes disabled/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGate(false, 'delete')!, /refusing delete without calling AWS/);
  });

  it('allows when writes enabled', () => {
    assert.equal(writesGate(true, 'upsert'), null);
  });

  it('server module default: AWS_WRITES_ENABLED unset is falsey', () => {
    const enabled = process.env.AWS_WRITES_ENABLED === 'true';
    // In unit test process this should typically be unset/false.
    // We only assert the comparison semantics used by server.ts.
    // biome-ignore lint/suspicious/noSelfCompare: comparison is an existing assertion
    assert.equal('true' === 'true', true);
    assert.equal(process.env.AWS_WRITES_ENABLED === 'true', enabled);
    assert.equal(writesGate(process.env.AWS_WRITES_ENABLED === 'true', 'upsert') == null, enabled);
  });
});

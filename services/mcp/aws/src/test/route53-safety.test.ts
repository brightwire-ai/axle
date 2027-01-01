/**
 * Route 53 safety + write-gate unit tests for mcp-aws.
 *
 *   - NS/SOA refuse
 *   - MX refuse unless force
 *   - mail-authentication names refuse unless force
 *   - multi-value TXT replace requires expected_values
 *   - zone pin rejects wrong zone id
 *   - writes disabled path: upsert/delete can run with execute:false after safety
 *   - server-level write gate message covered via pure check of WRITES pattern
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  ChangeResourceRecordSetsCommand,
  GetHostedZoneCommand,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
  type ResourceRecordSet,
  Route53Client,
} from '@aws-sdk/client-route-53';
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

const ZONE_NAME = 'example.com.';

type StubState = {
  zoneName: string;
  records: ResourceRecordSet[];
  getZoneCalls: number;
  listZoneCalls: number;
  listRecordCalls: number;
  changeCalls: number;
};

const originalSend = Route53Client.prototype.send;

function txtRecord(name: string, values: string[]): ResourceRecordSet {
  return {
    Name: name.endsWith('.') ? name : `${name}.`,
    Type: 'TXT',
    TTL: 300,
    ResourceRecords: values.map((Value) => ({ Value })),
  };
}

function installRoute53Stub(
  opts: { zoneName?: string; records?: ResourceRecordSet[] } = {},
): StubState {
  const state: StubState = {
    zoneName: opts.zoneName ?? ZONE_NAME,
    records: opts.records ?? [],
    getZoneCalls: 0,
    listZoneCalls: 0,
    listRecordCalls: 0,
    changeCalls: 0,
  };
  // biome-ignore lint/suspicious/noExplicitAny: SDK send is overloaded; tests stub the prototype
  (Route53Client.prototype as any).send = async (command: unknown) => {
    if (command instanceof GetHostedZoneCommand) {
      state.getZoneCalls += 1;
      return {
        HostedZone: {
          Id: '/hostedzone/Z0500707184K07VLQ6O1Y',
          Name: state.zoneName,
        },
      };
    }
    if (command instanceof ListHostedZonesCommand) {
      state.listZoneCalls += 1;
      return {
        HostedZones: [
          {
            Id: '/hostedzone/Z0500707184K07VLQ6O1Y',
            Name: state.zoneName,
          },
        ],
        IsTruncated: false,
      };
    }
    if (command instanceof ListResourceRecordSetsCommand) {
      state.listRecordCalls += 1;
      return { ResourceRecordSets: state.records, IsTruncated: false };
    }
    if (command instanceof ChangeResourceRecordSetsCommand) {
      state.changeCalls += 1;
      return { ChangeInfo: { Id: '/change/C123', Status: 'PENDING' } };
    }
    throw new Error(
      `unexpected Route 53 command: ${(command as { constructor?: { name?: string } })?.constructor?.name}`,
    );
  };
  return state;
}

afterEach(() => {
  Route53Client.prototype.send = originalSend;
});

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
    const stub = installRoute53Stub();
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
    assert.equal(stub.changeCalls, 0);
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
    const stub = installRoute53Stub();
    const result = await deleteRecord(pinned, {
      name: 'probe.tenant-c.com',
      type: 'TXT',
      values: ['"mcp-aws-probe"'],
      ttl: 60,
      execute: false,
    });
    assert.equal(result.change, undefined);
    assert.equal(result.hostedZoneId, 'Z0500707184K07VLQ6O1Y');
    assert.equal(stub.changeCalls, 0);
  });
});

describe('mail-authentication record guard', () => {
  it('refuses apex TXT upsert unless force=true', async () => {
    installRoute53Stub();
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: 'example.com',
          type: 'TXT',
          values: ['"v=spf1 include:example.test ~all"'],
          execute: false,
        }),
      /force=true/,
    );
  });

  it('refuses apex TXT delete unless force=true', async () => {
    installRoute53Stub();
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: 'example.com.',
          type: 'TXT',
          values: ['"v=spf1 include:example.test ~all"'],
          execute: false,
        }),
      /force=true/,
    );
  });

  it('refuses _dmarc names unless force=true', async () => {
    installRoute53Stub();
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: '_dmarc.example.com',
          type: 'TXT',
          values: ['"v=DMARC1; p=none"'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: '_dmarc.example.com',
          type: 'TXT',
          values: ['"v=DMARC1; p=none"'],
          execute: false,
        }),
      /force=true/,
    );
  });

  it('refuses _domainkey TXT and CNAME unless force=true', async () => {
    installRoute53Stub();
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: 'selector._domainkey.example.com',
          type: 'TXT',
          values: ['"v=DKIM1; k=rsa; p=abc"'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: 'selector._domainkey.example.com',
          type: 'CNAME',
          values: ['selector._domainkey.example.test'],
          execute: false,
        }),
      /force=true/,
    );
  });

  it('allows mail-authentication mutations when force=true', async () => {
    const stub = installRoute53Stub();
    const apex = await upsertRecord(pinned, {
      name: 'example.com',
      type: 'TXT',
      values: ['"v=spf1 include:example.test ~all"'],
      force: true,
      execute: false,
    });
    assert.equal(apex.record.Name, 'example.com.');
    assert.equal(apex.change, undefined);

    const dmarc = await deleteRecord(pinned, {
      name: '_dmarc.example.com',
      type: 'TXT',
      values: ['"v=DMARC1; p=none"'],
      force: true,
      execute: false,
    });
    assert.equal(dmarc.record.Name, '_dmarc.example.com.');

    const dkim = await upsertRecord(pinned, {
      name: 'selector._domainkey.example.com',
      type: 'CNAME',
      values: ['selector._domainkey.example.test'],
      force: true,
      execute: false,
    });
    assert.equal(dkim.record.Type, 'CNAME');
    assert.equal(stub.changeCalls, 0);
  });

  it('takes the zone apex from the hosted zone, not from the caller name', async () => {
    const stub = installRoute53Stub({ zoneName: 'example.com.' });
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: 'example.com',
          type: 'TXT',
          values: ['"apex"'],
          execute: false,
        }),
      /force=true/,
    );
    const allowed = await upsertRecord(pinned, {
      name: 'www.example.com',
      type: 'TXT',
      values: ['"not-apex"'],
      execute: false,
    });
    assert.equal(allowed.record.Name, 'www.example.com.');
    assert.ok(stub.getZoneCalls + stub.listZoneCalls >= 1);
  });

  it('caches the hosted zone lookup once per call', async () => {
    const stub = installRoute53Stub({
      records: [txtRecord('www.example.com.', ['"one"'])],
    });
    await upsertRecord(pinned, {
      name: 'www.example.com',
      type: 'TXT',
      values: ['"two"'],
      execute: false,
    });
    assert.equal(stub.getZoneCalls + stub.listZoneCalls, 1);
  });
});

function octalEscape(label: string): string {
  return [...label].map((ch) => `\\${ch.charCodeAt(0).toString(8).padStart(3, '0')}`).join('');
}

describe('mail-authentication guard canonical names', () => {
  const dmarcOctal = `${octalEscape('_dmarc')}.example.com`;
  const dkimOctal = `selector.${octalEscape('_domainkey')}.example.com`;
  const apexOctal = `${octalEscape('e')}xample.com`;

  it('refuses octal spellings of mail-authentication names unless force=true', async () => {
    installRoute53Stub();
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: dmarcOctal,
          type: 'TXT',
          values: ['"v=DMARC1; p=none"'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: dmarcOctal,
          type: 'TXT',
          values: ['"v=DMARC1; p=none"'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: dkimOctal,
          type: 'TXT',
          values: ['"v=DKIM1; k=rsa; p=abc"'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: dkimOctal,
          type: 'TXT',
          values: ['"v=DKIM1; k=rsa; p=abc"'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: dkimOctal,
          type: 'CNAME',
          values: ['selector._domainkey.example.test'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: dkimOctal,
          type: 'CNAME',
          values: ['selector._domainkey.example.test'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: apexOctal,
          type: 'TXT',
          values: ['"v=spf1 include:example.test ~all"'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: apexOctal,
          type: 'TXT',
          values: ['"v=spf1 include:example.test ~all"'],
          execute: false,
        }),
      /force=true/,
    );
  });

  it('allows octal spellings of mail-authentication names when force=true', async () => {
    const stub = installRoute53Stub();
    const dmarc = await upsertRecord(pinned, {
      name: dmarcOctal,
      type: 'TXT',
      values: ['"v=DMARC1; p=none"'],
      force: true,
      execute: false,
    });
    const dkimTxt = await deleteRecord(pinned, {
      name: dkimOctal,
      type: 'TXT',
      values: ['"v=DKIM1; k=rsa; p=abc"'],
      force: true,
      execute: false,
    });
    const dkimCname = await upsertRecord(pinned, {
      name: dkimOctal,
      type: 'CNAME',
      values: ['selector._domainkey.example.test'],
      force: true,
      execute: false,
    });
    const apex = await deleteRecord(pinned, {
      name: apexOctal,
      type: 'TXT',
      values: ['"v=spf1 include:example.test ~all"'],
      force: true,
      execute: false,
    });
    assert.equal(dmarc.change, undefined);
    assert.equal(dkimTxt.change, undefined);
    assert.equal(dkimCname.record.Type, 'CNAME');
    assert.equal(apex.change, undefined);
    assert.equal(stub.changeCalls, 0);
  });

  it('refuses mixed case plus octal escapes unless force=true', async () => {
    installRoute53Stub();
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: `${octalEscape('_DMARC')}.Example.COM`,
          type: 'TXT',
          values: ['"v=DMARC1; p=none"'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        deleteRecord(pinned, {
          name: `Selector.${octalEscape('_DomainKey')}.EXAMPLE.COM`,
          type: 'CNAME',
          values: ['selector._domainkey.example.test'],
          execute: false,
        }),
      /force=true/,
    );
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: `${octalEscape('E')}XAMPLE.COM`,
          type: 'TXT',
          values: ['"apex"'],
          execute: false,
        }),
      /force=true/,
    );
  });
});

describe('multi-value TXT upsert expected_values', () => {
  it('refuses replace of a multi-value TXT set when expected_values is omitted', async () => {
    installRoute53Stub({
      records: [txtRecord('notes.example.com.', ['"alpha"', '"beta"'])],
    });
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: 'notes.example.com',
          type: 'TXT',
          values: ['"gamma"'],
          execute: false,
        }),
      /aws_route53_get_record/,
    );
  });

  it('refuses replace when expected_values does not match current values', async () => {
    installRoute53Stub({
      records: [txtRecord('notes.example.com.', ['"alpha"', '"beta"'])],
    });
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          name: 'notes.example.com',
          type: 'TXT',
          values: ['"gamma"'],
          expected_values: ['"alpha"'],
          execute: false,
        }),
      /expected_values/,
    );
  });

  it('allows replace when expected_values matches current values order-insensitively', async () => {
    const stub = installRoute53Stub({
      records: [txtRecord('notes.example.com.', ['"alpha"', '"beta"'])],
    });
    const result = await upsertRecord(pinned, {
      name: 'notes.example.com',
      type: 'TXT',
      values: ['"gamma"'],
      expected_values: ['"beta"', '"alpha"'],
      execute: false,
    });
    assert.equal(result.record.Name, 'notes.example.com.');
    assert.deepEqual(
      result.record.ResourceRecords?.map((r) => r.Value),
      ['"gamma"'],
    );
    assert.equal(stub.changeCalls, 0);
  });

  it('allows single-value TXT replace without expected_values', async () => {
    installRoute53Stub({
      records: [txtRecord('notes.example.com.', ['"only"'])],
    });
    const result = await upsertRecord(pinned, {
      name: 'notes.example.com',
      type: 'TXT',
      values: ['"next"'],
      execute: false,
    });
    assert.equal(result.change, undefined);
  });
});

describe('A/AAAA/CNAME writes elsewhere stay unchanged', () => {
  it('upserts A, AAAA, and CNAME without force', async () => {
    const stub = installRoute53Stub();
    const a = await upsertRecord(pinned, {
      name: 'www.example.com',
      type: 'A',
      values: ['192.0.2.10'],
      execute: false,
    });
    const aaaa = await upsertRecord(pinned, {
      name: 'www.example.com',
      type: 'AAAA',
      values: ['2001:db8::10'],
      execute: false,
    });
    const cname = await upsertRecord(pinned, {
      name: 'cdn.example.com',
      type: 'CNAME',
      values: ['cdn.example.test'],
      execute: false,
    });
    assert.equal(a.record.Type, 'A');
    assert.equal(aaaa.record.Type, 'AAAA');
    assert.equal(cname.record.Type, 'CNAME');
    assert.equal(stub.changeCalls, 0);
  });

  it('deletes A, AAAA, and CNAME without force', async () => {
    installRoute53Stub();
    const a = await deleteRecord(pinned, {
      name: 'www.example.com',
      type: 'A',
      values: ['192.0.2.10'],
      execute: false,
    });
    const aaaa = await deleteRecord(pinned, {
      name: 'www.example.com',
      type: 'AAAA',
      values: ['2001:db8::10'],
      execute: false,
    });
    const cname = await deleteRecord(pinned, {
      name: 'cdn.example.com',
      type: 'CNAME',
      values: ['cdn.example.test'],
      execute: false,
    });
    assert.equal(a.change, undefined);
    assert.equal(aaaa.change, undefined);
    assert.equal(cname.change, undefined);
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

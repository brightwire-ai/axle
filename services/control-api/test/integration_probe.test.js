// PULSE-MERCURY-1: Mercury status is metadata, mercury_status is pass/fail, and a token never
// leaves the probe, the audit record, or the HTTP response.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import {
  MercuryProbe,
  mercuryAdmitted,
  mercuryFailure,
  mercuryResult,
  mercurySecretName,
  scrubProbeText,
} from '../src/integration-probe.js';
import { FakeAudit } from './fakes.js';

const SENTINEL = 'secret-token-fixture-SHOULD-NOT-SHOW-99';
const NAME = 'int--mercury--acme--MERCURY_BANK_TOKEN';

test('admission: a listed tenant, every tenant when the list is empty, nobody when mercury is absent', () => {
  assert.equal(mercuryAdmitted(new Map([['mercury', ['acme']]]), 'acme'), true);
  assert.equal(mercuryAdmitted(new Map([['mercury', ['acme']]]), 'other'), false);
  assert.equal(mercuryAdmitted(new Map([['mercury', []]]), 'other'), true);
  assert.equal(mercuryAdmitted(new Map([['serpapi', ['acme']]]), 'acme'), false);
  assert.equal(mercuryAdmitted(null, 'acme'), false);
  assert.equal(mercurySecretName('acme'), NAME);
  assert.throws(() => mercurySecretName('NOT A SLUG'), /invalid tenant/);
});

test('mercury_status keeps configured and drops every other field, including a token', () => {
  const leaked = {
    tenant: 'acme',
    configured: true,
    server: 'mercury',
    version: '0.3.0',
    token: SENTINEL,
    authorization: `Bearer ${SENTINEL}`,
  };
  const pass = mercuryResult(leaked);
  assert.deepEqual(pass, {
    pass: true,
    status: 'healthy',
    detail: 'mercury_status passed. The read-only token is present for this workspace.',
  });
  assert.equal(JSON.stringify(pass).includes(SENTINEL), false);
  const missing = mercuryResult({ configured: false, token: SENTINEL });
  assert.equal(missing.pass, false);
  assert.equal(missing.status, 'not configured');
  assert.equal(JSON.stringify(missing).includes(SENTINEL), false);
  assert.equal(JSON.stringify(mercuryResult(`token ${SENTINEL}`)).includes(SENTINEL), false);
  const failed = mercuryFailure(new Error(`upstream refused ${SENTINEL} Bearer ${SENTINEL}`));
  assert.equal(failed.status, 'error');
  assert.equal(failed.pass, false);
  assert.equal(JSON.stringify(failed).includes(SENTINEL), false);
  assert.match(failed.detail, /\[redacted\]/);
  assert.equal(
    scrubProbeText('mercury_status passed. The read-only token is present for this workspace.'),
    'mercury_status passed. The read-only token is present for this workspace.',
  );
});

function probe({ exists = true, tenants = ['acme'], call, catalogError = false } = {}) {
  const audit = new FakeAudit();
  const secrets = {
    enabled: true,
    catalog: async () => {
      if (catalogError) throw new Error(`catalog ${SENTINEL}`);
      return new Map([['mercury', tenants]]);
    },
    gcp: {
      getSecret: async (name) =>
        exists && name === NAME ? { name, labels: {}, payload: SENTINEL } : null,
    },
  };
  const gateway = {
    call: call || (async () => ({ configured: true, token: SENTINEL })),
  };
  return {
    audit,
    probe: new MercuryProbe({ secrets, gateway, audit, now: () => 1_700_000_000_000 }),
  };
}

test('read reports permitted and configured from metadata and never the payload', async () => {
  const { probe: p } = probe();
  const row = await p.read('acme');
  assert.deepEqual(row, {
    server: 'mercury',
    permitted: true,
    configured: true,
    status: 'configured',
    checkedAt: null,
  });
  assert.equal(JSON.stringify(row).includes(SENTINEL), false);
  const missing = await probe({ exists: false }).probe.read('acme');
  assert.equal(missing.configured, false);
  assert.equal(missing.status, 'not configured');
  const other = await p.read('other');
  assert.equal(other.permitted, false);
});

test('test returns pass or fail, audits neither the detail nor a token', async () => {
  const ok = probe();
  const pass = await ok.probe.test('acme', 'tenant:acme');
  assert.equal(pass.pass, true);
  assert.equal(pass.status, 'healthy');
  assert.equal(pass.tool, 'mercury_status');
  assert.equal(JSON.stringify(pass).includes(SENTINEL), false);
  assert.equal(ok.audit.events.at(-1).event, 'integration.tested');
  assert.equal(JSON.stringify(ok.audit.events).includes(SENTINEL), false);
  assert.deepEqual(ok.audit.events.at(-1).data, {
    server: 'mercury',
    tool: 'mercury_status',
    pass: true,
    status: 'healthy',
  });

  const bad = probe({
    call: async () => {
      throw new Error(`gateway 502 ${SENTINEL}`);
    },
  });
  const fail = await bad.probe.test('acme', 'tenant:acme');
  assert.equal(fail.pass, false);
  assert.equal(fail.status, 'error');
  assert.equal(JSON.stringify(fail).includes(SENTINEL), false);
  assert.equal(JSON.stringify(bad.audit.events).includes(SENTINEL), false);

  const absent = probe({ call: async () => ({ configured: false, token: SENTINEL }) });
  const none = await absent.probe.test('acme', 'tenant:acme');
  assert.equal(none.pass, false);
  assert.equal(none.status, 'not configured');
  assert.equal(JSON.stringify(none).includes(SENTINEL), false);
});

test('route: own tenant, cross-tenant refusal, scrubbed body, 503 when unwired', async () => {
  const acme = mintTenantToken('acme');
  const other = mintTenantToken('other');
  const lookupTenantToken = async (h) =>
    h === acme.hash
      ? { id: 't1', slug: 'acme' }
      : h === other.hash
        ? { id: 't2', slug: 'other' }
        : null;
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const serve = async (mercury) => {
    const router = buildRouter({
      tenants,
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit: new FakeAudit(),
      breakglass: {},
      mercury,
    });
    const server = createServer(
      createHandler({
        router,
        authenticator: createAuthenticator({ hubToken: 'H'.repeat(48), lookupTenantToken }),
        readiness: async () => true,
      }),
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  };
  const { probe: mercury, audit } = probe({
    call: async () => {
      throw new Error(`tool error ${SENTINEL}`);
    },
  });
  const { server, base } = await serve(mercury);
  try {
    const call = (path, tok, method = 'GET') =>
      fetch(base + path, { method, headers: { authorization: `Bearer ${tok.token}` } });
    let res = await call('/api/tenants/acme/integrations/mercury', acme);
    assert.equal(res.status, 200);
    let text = await res.text();
    assert.equal(JSON.parse(text).status, 'configured');
    assert.equal(text.includes(SENTINEL), false);
    res = await call('/api/tenants/acme/integrations/mercury', other);
    assert.equal(res.status, 403);
    res = await call('/api/tenants/acme/integrations/mercury/test', acme, 'POST');
    assert.equal(res.status, 200);
    text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.pass, false);
    assert.equal(body.status, 'error');
    assert.match(body.detail, /\[redacted\]/);
    assert.equal(text.includes(SENTINEL), false);
    assert.equal(JSON.stringify(audit.events).includes(SENTINEL), false);
  } finally {
    server.close();
  }
  const off = await serve(null);
  try {
    const res = await fetch(`${off.base}/api/tenants/acme/integrations/mercury`, {
      headers: { authorization: `Bearer ${acme.token}` },
    });
    assert.equal(res.status, 503);
  } finally {
    off.server.close();
  }
});

// rag-source requests (docs/plan/rag-platform-plan.md RG11): payload contract, the line-level modules.yaml edit
// (only values.connectors.<source> of the rag-api entry changes), enable/disable round trip, resync has no PR.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseYaml } from '../src/miniyaml.js';
import { planRagSource, setRagConnector, validateRagSourcePayload } from '../src/ragsource.js';
import { validateRequestInput } from '../src/requests.js';

const MODULES = `# Modules for alpha.
modules:
  # Planka boards
  - name: planka
    enabled: true
    values:
      connectors:
        fireflies:
          enabled: true   # not rag-api: must stay
  # RAG memory
  - name: rag-api
    version: "0.0.0-dev.20260927043857"  # canary
    enabled: true
    values:
      database:
        host: 10.0.0.2
      indexer:
        bucket: example-alpha-docs
  - name: twenty
    enabled: false
`;

const req = (payload) => ({ kind: 'rag-source', summary: 'index our drive', payload });

test('payload contract', () => {
  assert.deepEqual(
    validateRequestInput(req({ source: 'fireflies', action: 'enable', config: { sinceDays: 30 } }))
      .payload,
    { source: 'fireflies', action: 'enable', config: { sinceDays: 30 } },
  );
  assert.throws(
    () => validateRequestInput(req({ source: 'dropbox', action: 'enable' })),
    /payload.source/,
  );
  assert.throws(
    () => validateRequestInput(req({ source: 'gdrive', action: 'wipe' })),
    /payload.action/,
  );
  assert.throws(
    () => validateRequestInput(req({ source: 'gdrive', action: 'enable', config: { sites: 'x' } })),
    /sharepoint only/,
  );
  assert.throws(
    () =>
      validateRequestInput(
        req({ source: 'sharepoint', action: 'enable', config: { sites: 'a\nb' } }),
      ),
    /comma-separated/,
  );
  assert.throws(
    () =>
      validateRequestInput(
        req({ source: 'fireflies', action: 'enable', config: { sinceDays: 0 } }),
      ),
    /1-3650/,
  );
  assert.throws(
    () =>
      validateRequestInput(
        req({ source: 'fireflies', action: 'disable', config: { sinceDays: 5 } }),
      ),
    /action enable only/,
  );
  assert.throws(
    () =>
      validateRequestInput(req({ source: 'fireflies', action: 'enable', config: { limit: 5 } })),
    /not supported/,
  );
  assert.throws(
    () => validateRequestInput(req({ source: 'fireflies', action: 'enable', token: 'x' })),
    /unknown keys/,
  );
  assert.equal(
    validateRagSourcePayload({
      source: 'gdrive',
      action: 'resync',
      via: 'pulse',
      requestedBy: 'a@b.c',
    }).via,
    'pulse',
  );
});

test('enable adds values.connectors.<source> to the rag-api entry and nothing else', () => {
  const out = setRagConnector(MODULES, 'sharepoint', {
    enabled: true,
    config: { sites: 'https://x.sharepoint.com/sites/matters' },
  });
  const block =
    '        bucket: example-alpha-docs\n      connectors:\n        sharepoint:\n          enabled: true\n          sites: "https://x.sharepoint.com/sites/matters"\n  - name: twenty';
  assert.equal(
    out,
    MODULES.replace('        bucket: example-alpha-docs\n  - name: twenty', block),
    'only the four connector lines are inserted',
  );
  const doc = parseYaml(out);
  const rag = doc.modules.find((m) => m.name === 'rag-api');
  assert.equal(rag.values.indexer.bucket, 'example-alpha-docs');
  assert.deepEqual(rag.values.connectors.sharepoint, {
    enabled: true,
    sites: 'https://x.sharepoint.com/sites/matters',
  });
  assert.equal(
    doc.modules.find((m) => m.name === 'planka').values.connectors.fireflies.enabled,
    true,
  );
  assert.equal(doc.modules.find((m) => m.name === 'twenty').enabled, false);
});

test('disable/enable round trip edits the same keys in place and keeps comments', () => {
  const on = setRagConnector(MODULES, 'fireflies', { enabled: true, config: { sinceDays: 30 } });
  const off = setRagConnector(on, 'fireflies', { enabled: false });
  assert.equal(off.split('\n').length, on.split('\n').length, 'disable changes a line, adds none');
  assert.match(off, /\n {10}enabled: false\n {10}sinceDays: 30\n/);
  const again = setRagConnector(off, 'fireflies', { enabled: true, config: { sinceDays: 30 } });
  assert.equal(again, on);
  const second = setRagConnector(on, 'gdrive', { enabled: true });
  const rag = parseYaml(second).modules.find((m) => m.name === 'rag-api');
  assert.deepEqual(Object.keys(rag.values.connectors), ['fireflies', 'gdrive']);
  assert.match(second, /version: "0.0.0-dev.20260927043857" {2}# canary/);
});

test('an entry without values gets a values block; a spoke without rag-api is refused', () => {
  const bare = 'modules:\n  - name: rag-api\n    enabled: true\n';
  assert.equal(
    setRagConnector(bare, 'gdrive', { enabled: true }),
    'modules:\n  - name: rag-api\n    enabled: true\n    values:\n      connectors:\n        gdrive:\n          enabled: true\n',
  );
  assert.throws(
    () =>
      setRagConnector('modules:\n  - name: planka\n    enabled: true\n', 'gdrive', {
        enabled: true,
      }),
    /no rag-api module entry/,
  );
});

test('planRagSource: fleet plan for enable/disable, none for resync', () => {
  const plan = planRagSource({
    slug: 'alpha',
    kind: 'rag-source',
    payload: { source: 'fireflies', action: 'enable', config: { sinceDays: 14 } },
  });
  assert.equal(plan.path, 'spokes/alpha/modules.yaml');
  assert.match(plan.summary, /connectors.fireflies.enabled -> true \(sinceDays\)/);
  assert.match(plan.edit(MODULES), /sinceDays: 14/);
  assert.match(
    planRagSource({
      slug: 'alpha',
      kind: 'rag-source',
      payload: { source: 'gdrive', action: 'disable' },
    }).edit(MODULES),
    /gdrive:\n {10}enabled: false/,
  );
  assert.throws(
    () =>
      planRagSource({
        slug: 'alpha',
        kind: 'rag-source',
        payload: { source: 'gdrive', action: 'resync' },
      }),
    (e) => e.status === 501 && /create job --from=cronjob\/rag-connector-gdrive/.test(e.message),
  );
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const plugin = require('../dist/index.js');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const BASE_ARGS = {
  site_id: 'site-1',
  drive_id: 'drive-1',
  item_id: 'item-1',
  version_id: '2.0',
};

test('only explicitly enabled agents receive the review tools with a strict schema', () => {
  assert.equal(plugin.createDownloadTool({ agentId: 'main' }, []), null);
  assert.equal(plugin.createPreflightTool({ agentId: 'reviewer' }, ['main']), null);
  const download = plugin.createDownloadTool({ agentId: 'main' }, ['main']);
  const preflight = plugin.createPreflightTool({ agentId: 'main' }, ['main']);
  assert.equal(download.name, 'office_document_download_version');
  assert.equal(preflight.name, 'office_document_review_preflight');
  assert.equal(download.parameters.additionalProperties, false);
  assert.deepEqual(download.parameters.required, ['site_id', 'drive_id', 'item_id', 'version_id']);
  for (const forbidden of ['content_base64', 'path', 'file', 'bytes', 'conflict', 'overwrite']) {
    assert.equal(download.parameters.properties[forbidden], undefined);
  }
});

test('register wires both tools and refuses invalid config fail-closed', () => {
  const registered = [];
  plugin.register({
    pluginConfig: {
      allowedAgents: ['main'],
      mcpUrl: 'http://127.0.0.1:8091/mcp/sharepoint',
    },
    registerTool: (factory, opts) => registered.push([factory, opts]),
  });
  assert.equal(registered.length, 2);
  assert.equal(registered[0][1].name, 'office_document_download_version');
  assert.equal(registered[1][1].name, 'office_document_review_preflight');
  assert.equal(registered[0][0]({ agentId: 'main' }).name, 'office_document_download_version');
  assert.equal(registered[0][0]({ agentId: 'reviewer' }), null);
});

test('calls governed SharePoint review tools over fixed loopback', async () => {
  const seen = [];
  const result = await plugin.callSharePointTool(
    'sharepoint_download_version',
    'office-download-version',
    BASE_ARGS,
    {
      fetch: async (url, opts) => {
        seen.push({ url, opts });
        const rpc = JSON.parse(opts.body);
        assert.equal(rpc.params.name, 'sharepoint_download_version');
        assert.deepEqual(rpc.params.arguments, BASE_ARGS);
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 'office-download-version',
            result: { content: [{ type: 'text', text: 'ok' }] },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://127.0.0.1:8090/mcp/sharepoint');
  assert.equal(seen[0].opts.redirect, 'error');
  assert.equal(result.content[0].text, 'ok');
});

test('refuses a path-like version id and extra arguments', () => {
  assert.throws(() => plugin.validateReviewArgs({ ...BASE_ARGS, version_id: '../x' }));
  assert.throws(() => plugin.validateReviewArgs({ ...BASE_ARGS, path: '/tmp/x' }));
});

test('spoke-base default seat policy allows review tools without widening SharePoint', async () => {
  const { parseJson5 } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'services/sidecar/src/json5.js')).href
  );
  const { matchesAny } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'services/control-api/src/globs.js')).href
  );
  const agents = parseJson5(
    fs.readFileSync(path.join(REPO_ROOT, 'packs/spoke-base/defaults/agents.local.json5'), 'utf8'),
  );
  const allowed = (seat, tool) => {
    const tools = agents.entries[seat].tools;
    return matchesAny(tool, tools.allow || []) && !matchesAny(tool, tools.deny || []);
  };
  assert.equal(allowed('main', 'office_document_download_version'), true);
  assert.equal(allowed('main', 'office_document_review_preflight'), true);
  assert.equal(allowed('main', 'sharepoint__sharepoint_download_version'), true);
  assert.equal(allowed('main', 'sharepoint-main__sharepoint_word_review_preflight'), true);
  assert.equal(allowed('main', 'sharepoint__sharepoint_delete_item'), false);
  for (const seat of ['engineering', 'reviewer']) {
    assert.equal(allowed(seat, 'office_document_download_version'), false);
  }

  const manifest = fs.readFileSync(path.join(REPO_ROOT, 'packs/spoke-base/pack.yaml'), 'utf8');
  for (const rel of ['defaults/agents.local.json5', 'skills/office-documents/SKILL.md']) {
    const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = manifest.match(new RegExp(`- path: ${escaped}\\n\\s+sha256: ([0-9a-f]{64})`));
    assert.ok(m, `pack.yaml missing hash for ${rel}`);
    const actual = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(REPO_ROOT, 'packs/spoke-base', rel)))
      .digest('hex');
    assert.equal(m[1], actual, `pack.yaml sha256 mismatch for ${rel}`);
  }
});

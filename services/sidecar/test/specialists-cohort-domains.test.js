import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson5 } from '../src/json5.js';
import {
  applySpecialistRegistry,
  DATA_DOMAINS,
  projectEntry,
  renderSpecialistsMd,
  toolsFor,
} from '../src/specialists.js';

const manifestUrl = (server) => new URL(`../../mcp/${server}/tools.yaml`, import.meta.url);
const manifestsPresent = ['akaunting', 'mercury', 'crm', 'gmail', 'outlook'].every((s) =>
  existsSync(manifestUrl(s)),
);

test('Sidecar DATA_DOMAINS matches all five hub MCP manifests', {
  skip: !manifestsPresent && 'manifests not in this checkout',
}, async () => {
  const namesOf = async (server) => {
    const text = await readFile(manifestUrl(server), 'utf8');
    return [...text.matchAll(/^\s+- name: (\S+)\s*$/gm)].map((m) => m[1]).sort();
  };
  assert.deepEqual(
    [
      ...DATA_DOMAINS.books.readTools,
      ...DATA_DOMAINS.books.writeTools,
      ...DATA_DOMAINS.books.deleteTools,
    ].sort(),
    await namesOf('akaunting'),
  );
  assert.deepEqual([...DATA_DOMAINS.bank.readTools].sort(), await namesOf('mercury'));
  assert.deepEqual(
    [
      ...DATA_DOMAINS.crm.readTools,
      ...DATA_DOMAINS.crm.writeTools,
      ...DATA_DOMAINS.crm.deleteTools,
    ].sort(),
    await namesOf('crm'),
  );
  assert.deepEqual(
    [
      ...DATA_DOMAINS.outlook.readTools,
      ...DATA_DOMAINS.outlook.writeTools,
      ...DATA_DOMAINS.outlook.deniedTools,
    ].sort(),
    await namesOf('outlook'),
  );
  const gmailNames = await namesOf('gmail');
  assert.deepEqual(
    [
      ...DATA_DOMAINS.gmail.readTools,
      ...DATA_DOMAINS.gmail.writeTools,
      ...DATA_DOMAINS.gmail.deniedTools,
      ...DATA_DOMAINS.gcal.readTools,
      ...(gmailNames.includes('gmail_delete_draft') ? DATA_DOMAINS.gmail.deleteTools : []),
    ].sort(),
    gmailNames,
  );
});

test('Sidecar projects per-seat loopback MCP clients for gmail/gcal, outlook, and crm, and cleans up on retire', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'specialists-cohort-'));
  try {
    const overlayDir = join(dir, 'overlay');
    const workspaceDir = join(dir, 'workspace');
    await mkdir(overlayDir);
    await writeFile(
      join(overlayDir, 'agents.local.json5'),
      JSON.stringify({ entries: { main: { name: 'Main' } } }),
    );
    const options = {
      overlayDir,
      workspaceDir,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      baseConfig: { agents: { ownership: 'explicit' }, mcp: { servers: {} } },
    };
    const mailRow = (dataAccess = ['workspace', 'gmail', 'gcal']) => ({
      id: 'mail',
      status: 'active',
      spec: {
        id: 'mail',
        name: 'Mail',
        description: 'Send mail tasks. Do not send Drive tasks.',
        delegate: 'Send one complete mail request.',
        instructions: 'Handle mail searches, calendar lookups, and unsent drafts.',
        dataAccess,
        gmailDraftDeletes: false,
        skills: [],
        canSpawn: [],
        extraTools: [],
        modelTier: 'plan',
      },
    });
    const outlookRow = {
      id: 'outlook-seat',
      status: 'active',
      spec: {
        id: 'outlook-seat',
        name: 'Outlook Mail',
        description: 'Send Outlook tasks. Do not send SharePoint tasks.',
        delegate: 'Send one Outlook request.',
        instructions: 'Handle Outlook mail and calendar reads plus unsent drafts.',
        dataAccess: ['workspace', 'outlook'],
        skills: [],
        canSpawn: [],
        extraTools: [],
        modelTier: 'plan',
      },
    };
    const salesRow = {
      id: 'sales',
      status: 'active',
      spec: {
        id: 'sales',
        name: 'Sales',
        description: 'Send CRM lookups. Do not send bookkeeping.',
        delegate: 'Send one CRM task.',
        instructions: 'Read CRM pipeline records and summarize account state.',
        dataAccess: ['workspace', 'crm'],
        skills: [],
        canSpawn: [],
        extraTools: [],
        modelTier: 'plan',
      },
    };

    const res = await applySpecialistRegistry({
      ...options,
      rows: [mailRow(), outlookRow, salesRow],
    });
    assert.equal(res.needsRestart, true);
    const clients = parseJson5(await readFile(join(overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.deepEqual(clients['gmail-mail'], {
      url: 'http://127.0.0.1:8090/mcp/gmail',
      transport: 'streamable-http',
      headers: { 'X-Axle-Persona': 'mail' },
    });
    assert.deepEqual(clients['outlook-outlook-seat'], {
      url: 'http://127.0.0.1:8090/mcp/outlook',
      transport: 'streamable-http',
      headers: { 'X-Axle-Persona': 'outlook-seat' },
    });
    assert.deepEqual(clients['crm-sales'], {
      url: 'http://127.0.0.1:8090/mcp/crm',
      transport: 'streamable-http',
      headers: { 'X-Axle-Persona': 'sales' },
    });

    // Dropping gmail while keeping gcal MUST keep the shared gmail-mail client alive.
    await applySpecialistRegistry({
      ...options,
      rows: [mailRow(['workspace', 'gcal']), outlookRow, salesRow],
    });
    const gcalOnly = parseJson5(await readFile(join(overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.deepEqual(gcalOnly['gmail-mail'], clients['gmail-mail']);

    // Retiring all three removes all three clients cleanly.
    await applySpecialistRegistry({
      ...options,
      rows: [
        { ...mailRow(), status: 'retired' },
        { ...outlookRow, status: 'retired' },
        { ...salesRow, status: 'retired' },
      ],
    });
    const afterRetire = parseJson5(await readFile(join(overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.deepEqual(afterRetire, {});

    // Reads line lists crm, gmail, gcal, outlook
    const md = renderSpecialistsMd([mailRow(), outlookRow, salesRow]);
    assert.match(md, /Reads: gmail, gcal\./);
    assert.match(md, /Reads: outlook\./);
    assert.match(md, /Reads: crm\./);

    // Outlook entry denies the 5 ADR-020 tools; CRM projects read-only by default.
    const outEntry = projectEntry(outlookRow.spec);
    assert.equal(
      outEntry.tools.allow.filter((t) => t.startsWith('outlook-outlook-seat__')).length,
      14,
    );
    assert.ok(outEntry.tools.deny.includes('outlook__outlook_send_mail'));
    assert.ok(outEntry.tools.deny.includes('outlook-outlook-seat__outlook_send_mail'));
    const crmAllow = toolsFor(salesRow.spec).filter((t) => t.startsWith('crm-sales__'));
    assert.equal(crmAllow.length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

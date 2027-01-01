// Run once per batch for one configured spoke, under its own workload identity.
// An external controller refreshes the audience-specific bearer files independently.
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { GraphInboxQueue, GraphInboxRejected } from './graph-queue.js';
import { Identity } from './identity.js';
import { handoffOutlookEvent, type StoredInbound } from './outlook-handoff.js';

const file = z.string().refine(isAbsolute, 'expected absolute path');
const endpoint = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    url.pathname === '/' &&
    !url.search &&
    !url.hash
  );
}, 'a trusted HTTPS origin is required');
export const configSchema = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    tenantId: z.guid(),
    mailboxId: z.guid(),
    mailbox: z.email(),
    orgDomains: z.array(z.string().min(1)).min(1),
    database: file,
    mailClientId: z.guid(),
    directoryClientId: z.guid(),
    mailFederatedFile: file,
    directoryFederatedFile: file,
    recordsOrigin: endpoint,
    controlOrigin: endpoint,
    recordsBearerFile: file,
    controlBearerFile: file,
  })
  .strict();

async function main() {
  const raw = await readFile(file.parse(process.env.GRAPH_OUTLOOK_WORKER_CONFIG), 'utf8');
  const cfg = configSchema.parse(JSON.parse(raw));
  if (
    cfg.mailClientId === cfg.directoryClientId ||
    cfg.recordsBearerFile === cfg.controlBearerFile
  ) {
    throw new Error('separate identity bindings are required');
  }
  const binding = {
    ...cfg,
    tenantId: cfg.tenantId.toLowerCase(),
    mailboxId: cfg.mailboxId.toLowerCase(),
  };
  const identity = (clientId: string, federatedTokenFile: string) =>
    new Identity({
      provider: 'azure',
      azure: { tenantId: binding.tenantId, clientId, federatedTokenFile },
    });
  const mail = identity(cfg.mailClientId, cfg.mailFederatedFile);
  const directory = identity(cfg.directoryClientId, cfg.directoryFederatedFile);
  const recordsURL = (id: string) =>
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    new URL('/internal/outlook/' + binding.slug + '/inbound/' + id, cfg.recordsOrigin);
  const request = async (url: URL, filePath: string, method = 'GET', payload?: unknown) => {
    const token = (await readFile(filePath, 'utf8')).trim();
    if (!token) throw new Error('missing service identity');
    return fetch(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  };
  const queue = new GraphInboxQueue(cfg.database);
  try {
    for (let i = 0; i < 100; i++) {
      const worked = await queue.processNext(
        (event, id) =>
          handoffOutlookEvent(event, id, {
            bindingFor: async (slug) => (slug === binding.slug ? binding : null),
            graphToken: async () => mail.token('graph'),
            memberFor: async (_binding, from) => {
              if (
                !/^[^@\s/]+@[^@\s/]+$/.test(from) ||
                !binding.orgDomains.some(
                  (domain) => domain.toLowerCase() === from.split('@')[1]?.toLowerCase(),
                )
              ) {
                throw new GraphInboxRejected('policy-rejected');
              }
              const url = new URL(
                // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
                'https://graph.microsoft.com/v1.0/users/' + encodeURIComponent(from),
              );
              url.searchParams.set('$select', 'id,accountEnabled,mail,userType');
              const res = await fetch(url, {
                // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
                headers: { Authorization: 'Bearer ' + (await directory.token('graph')) },
                redirect: 'error',
                signal: AbortSignal.timeout(15000),
              });
              if (res.status === 404) throw new GraphInboxRejected('policy-rejected');
              if (!res.ok) throw new Error('directory unavailable');
              return res.json();
            },
            read: async (_binding, key) => {
              const res = await request(recordsURL(key), cfg.recordsBearerFile);
              if (res.status === 404) return null;
              if (res.status !== 200) throw new Error('record lookup unavailable');
              return res.json() as Promise<StoredInbound>;
            },
            accept: async (_binding, row) => {
              const res = await request(
                recordsURL(row.inboundId),
                cfg.recordsBearerFile,
                'PUT',
                row,
              );
              if (res.status !== 200 && res.status !== 201)
                throw new Error('record acceptance pending');
              return res.json() as Promise<StoredInbound>;
            },
            turn: async (slug, payload) => {
              // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
              const url = new URL('/api/tenants/' + slug + '/email-turn', cfg.controlOrigin);
              const res = await request(url, cfg.controlBearerFile, 'POST', payload);
              if (res.status !== 200 && res.status !== 202)
                throw new Error('turn acceptance pending');
              const receipt = (await res.json()) as { id?: string; status?: string };
              if (!receipt.id || !receipt.status) throw new Error('invalid turn receipt');
            },
          }),
        120000,
        binding,
      );
      if (!worked) break;
    }
  } finally {
    queue.close();
  }
}

if (process.argv[1]?.endsWith('outlook-worker.js') || process.argv[1]?.endsWith('outlook-worker')) {
  main().catch(() => {
    // Keep mail content, identifiers, addresses and bearer values out of logs.
    console.error(JSON.stringify({ type: 'graph-inbound.worker', status: 'error' }));
    process.exitCode = 1;
  });
}

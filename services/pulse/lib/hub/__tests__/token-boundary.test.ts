/**
 * HP02: the hub admin's access and refresh tokens never reach the browser. Client modules may not import the
 * token modules (only types), the token accessor is `server-only`, and what the Queue hands to the client (the
 * read model and the decision gate) holds no token.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { decisionGate, QueueView } from '@/components/hub/queue-view';
import { loadQueue } from '../queue';
import { json, REQUESTS } from './fixtures';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TOKEN_MODULES =
  /from\s+["'](?:@\/lib\/hub\/(?:human-token|human-session|control-api|decision)|@\/lib\/human\/(?:token|session)|@\/lib\/integrations\/credential-(?:entry|gate)|@\/lib\/auth|\.\.?\/[^"']*(?:human-token|human-session|human\/token|human\/session|credential-entry|credential-gate))["']/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (['node_modules', '.next', '__tests__'].includes(name)) return [];
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

describe('token boundary', () => {
  it('no client module imports a token module except for types', () => {
    const offenders: string[] = [];
    for (const f of ['app', 'components', 'lib'].flatMap((d) => files(join(ROOT, d)))) {
      const text = readFileSync(f, 'utf8');
      if (!/^\s*["']use client["']/.test(text)) continue;
      for (const line of text.split('\n')) {
        if (TOKEN_MODULES.test(line) && !/^\s*import\s+type\s/.test(line))
          offenders.push(`${relative(ROOT, f)}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the token accessors are server-only (hub and spoke)', () => {
    for (const f of [
      'lib/hub/human-token.ts',
      'lib/human/token.ts',
      'lib/integrations/credential-gate.ts',
    ]) {
      expect(readFileSync(join(ROOT, f), 'utf8'), f).toMatch(/^import ['"]server-only['"];/);
    }
  });

  it('the Queue model and markup carry no token', async () => {
    const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.casey.SIGNATURE-HUMAN';
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/requests') return json(REQUESTS);
      if (path === '/api/tenants') return json([{ slug: 'brightwire' }]);
      return json([]);
    }) as unknown as typeof fetch;
    const model = await loadQueue({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_service',
      humanToken: HUMAN,
      fetchImpl,
    });
    const gate = decisionGate({ admin: true, humanState: 'active' });
    const html = renderToStaticMarkup(createElement(QueueView, { model, view: 'waiting', gate }));
    for (const out of [JSON.stringify(model), JSON.stringify(gate), html]) {
      expect(out).not.toContain('SIGNATURE-HUMAN');
      expect(out).not.toContain('axh_pulse_service');
    }
    expect(html).toContain('>Approve</button>');
  });
});

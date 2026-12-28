/**
 * loadUnifiedModels keeps every non-hub spoke in `spokeGroups` even when it has zero reported
 * model-auth providers, so unpaired spokes stay visible on `/models#spokes`.
 */

import { describe, expect, it } from 'vitest';
import { loadUnifiedModels } from '../model-auth';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('loadUnifiedModels', () => {
  it('includes spokes with zero reported model-auth providers in spokeGroups alongside paired spokes', async () => {
    const fetchImpl = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/fleet/model-auth') {
        return json({
          tenants: [
            {
              slug: 'hub',
              reportedAt: '2026-12-09T20:19:00Z',
              stale: false,
              agents: [
                {
                  agentId: 'main',
                  chain: ['openai/gpt-6-astra', 'litellm/default'],
                  providers: [{ provider: 'openai-codex', status: 'ok' }],
                },
              ],
            },
            {
              slug: 'paired-spoke',
              reportedAt: '2026-12-09T20:19:00Z',
              stale: false,
              agents: [
                {
                  agentId: 'main',
                  chain: ['xai/grok-4.7', 'litellm/default'],
                  providers: [{ provider: 'xai', status: 'ok' }],
                },
              ],
            },
            {
              slug: 'unpaired-spoke',
              reportedAt: '2026-12-09T20:19:00Z',
              stale: false,
              agents: [{ agentId: 'main', chain: ['litellm/default'], providers: [] }],
            },
          ],
        });
      }
      if (path === '/api/tenants/hub-assistant/model-auth') {
        return json({ slug: 'hub-assistant', reportedAt: null, stale: true, agents: [] });
      }
      return json({ error: 'not found' }, 404);
    }) as typeof fetch;

    const data = await loadUnifiedModels({
      baseUrl: 'http://control-api.test:8080',
      humanToken: 'human-token',
      includeEmail: true,
      hubSlug: 'hub',
      now: Date.parse('2026-12-09T20:20:00Z'),
      fetchImpl,
    });

    expect(data.error).toBeNull();
    expect(data.hubRows.map((r) => [r.slug, r.provider])).toEqual([
      ['hub', 'xai'],
      ['hub', 'openai-codex'],
      ['hub', 'anthropic'],
      ['hub', 'google'],
    ]);
    expect(data.spokeGroups?.map((g) => g.slug)).toEqual(['paired-spoke', 'unpaired-spoke']);
    const unpaired = data.spokeGroups?.find((g) => g.slug === 'unpaired-spoke');
    expect(unpaired?.rows.map((r) => [r.provider, r.availability?.kind])).toEqual([
      ['xai', 'sidecar-too-old'],
      ['openai', 'sidecar-too-old'],
      ['anthropic', 'unavailable-on-target'],
      ['google', 'unavailable-on-target'],
    ]);
    expect(unpaired?.chain).toEqual(['litellm/default']);
  });
});

/**
 * The ControlApiClient's subscription default-model Save call (Casey 2026-11-19): it posts `{family, model}` to the
 * spoke's save route — not the spoke Propose change's draft route — and surfaces the Control API's refusal statuses.
 */
import { describe, expect, it } from 'vitest';
import { ControlApiClient, type DefaultModelSave } from '../control-api';

const SAVE = '/api/tenants/example/model-auth/default-model/save';
const MERGED: DefaultModelSave = {
  slug: 'brightwire',
  family: 'openai',
  model: 'openai/gpt-5.5',
  from: 'openai/gpt-5.6-sol',
  path: 'spokes/example/values.yaml',
  key: 'sidecar.modelAuthChain.openaiModel',
  pr: {
    number: 41,
    url: 'https://github.example/org/fleet/pull/41',
    branch: 'model-auth/brightwire/openai-model-save',
    sha: 'sha-1',
    reused: false,
    draft: false,
  },
  merged: true,
  mergeSha: 'merge-41',
};

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

describe('ControlApiClient.saveDefaultModel (the hub Save)', () => {
  it("posts {family, model} to the save route with the caller's token (the hub admin's own, never the service token)", async () => {
    const calls: {
      method: string;
      path: string;
      bearer: string;
      body: Record<string, unknown> | null;
    }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      calls.push({
        method: init?.method ?? 'GET',
        path: u.pathname,
        bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
          /^Bearer /,
          '',
        ),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return json(MERGED);
    }) as unknown as typeof fetch;
    const client = new ControlApiClient({
      baseUrl: 'http://control-api:8080',
      slug: 'example',
      token: 'hub-admin-access-token',
      fetchImpl,
    });
    const out = await client.saveDefaultModel({ family: 'openai', model: 'openai/gpt-5.5' });
    expect(out).toEqual(MERGED);
    expect(calls).toEqual([
      {
        method: 'POST',
        path: SAVE,
        bearer: 'hub-admin-access-token',
        body: { family: 'openai', model: 'openai/gpt-5.5' },
      },
    ]);
  });

  it("keeps the Control API's refusal as a ControlApiError with its status (the route maps it to plain language)", async () => {
    const fetchImpl = (async () =>
      json(
        {
          error:
            "openai/gpt-6.1-sol cannot be submitted: not available on this workspace's gateway version yet",
        },
        422,
      )) as unknown as typeof fetch;
    const client = new ControlApiClient({
      baseUrl: 'http://control-api:8080',
      slug: 'example',
      token: 't',
      fetchImpl,
    });
    await expect(
      client.saveDefaultModel({ family: 'openai', model: 'openai/gpt-6.1-sol' }),
    ).rejects.toMatchObject({ status: 422, message: /gateway version/ });
  });
});

import { describe, expect, it } from 'vitest';
import {
  confirmReleaseAdopt,
  confirmReleaseAutoUpdate,
  confirmReleaseMerge,
  previewReleaseAdopt,
  previewReleaseAutoUpdate,
  previewReleaseMerge,
  readReleaseAutoUpdate,
} from '../release-adopt';
import { json } from './fixtures';

const HUMAN = 'eyJ.human-admin.sig';
const CNF = `cnf_${'a'.repeat(32)}`;
const DIGEST = `sha256:${'b'.repeat(64)}`;
const SHA = 'c'.repeat(40);

describe('release-adopt helpers', () => {
  it('refuses mutable versions, malformed digests, and missing human tokens before calling Control API', async () => {
    const badVer = await previewReleaseAdopt({ humanToken: HUMAN }, { version: 'main' });
    expect(badVer).toMatchObject({ ok: false, status: 400 });

    const badDig = await previewReleaseAdopt(
      { humanToken: HUMAN },
      { version: 'v1.4.0', digest: 'bad' },
    );
    expect(badDig).toMatchObject({ ok: false, status: 400 });

    const noHuman = await previewReleaseAdopt({ humanToken: null }, { version: 'v1.4.0' });
    expect(noHuman).toMatchObject({ ok: false, status: 401, reauth: true });
  });

  it('runs preview -> accept -> adopt with human token only', async () => {
    const calls: { path: string; body: unknown }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (path === '/api/confirmations') {
        return json({
          id: CNF,
          expiresAt: Date.now() + 300_000,
          preview: {
            repo: 'example-org/example-fleet',
            workflow: 'adopt-release.yml',
            ref: 'main',
            version: 'v1.4.0',
            digest: DIGEST,
            downgrade: false,
            effect: 'Dispatches adopt-release.yml',
            auditEvent: 'repo.write',
          },
        });
      }
      if (path === `/api/confirmations/${CNF}/accept`) return json({ id: CNF, confirmed: true });
      if (path === '/api/hub/releases/adopt') {
        return json(
          {
            repo: 'example-org/example-fleet',
            workflow: 'adopt-release.yml',
            ref: 'main',
            version: 'v1.4.0',
            digest: DIGEST,
            downgrade: false,
            runId: '9001',
            url: 'https://github.com/example-org/example-fleet/actions/runs/9001',
            dispatchedAt: '2026-12-11T12:00:00Z',
          },
          202,
        );
      }
      return json({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const opts = { baseUrl: 'https://control.example.test', humanToken: HUMAN, fetchImpl };
    const p = await previewReleaseAdopt(opts, { version: 'v1.4.0', digest: DIGEST });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.data.confirmationId).toBe(CNF);

    const c = await confirmReleaseAdopt(opts, {
      confirmationId: p.data.confirmationId,
      repo: p.data.repo,
      version: p.data.version,
      digest: p.data.digest,
      downgrade: p.data.downgrade,
    });
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.data.runId).toBe('9001');
    expect(calls.map((x) => x.path)).toEqual([
      '/api/confirmations',
      `/api/confirmations/${CNF}/accept`,
      '/api/hub/releases/adopt',
    ]);
  });

  it('runs preview -> accept -> merge with exact SHA binding', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === '/api/confirmations') {
        return json({
          id: CNF,
          expiresAt: Date.now() + 300_000,
          preview: {
            repo: 'example-org/example-fleet',
            number: 42,
            sha: SHA,
            title: 'Adopt Axle release v1.4.0',
            headRef: 'release/v1.4.0',
            baseRef: 'main',
            draft: false,
            url: 'https://github.com/example-org/example-fleet/pull/42',
            effect: 'Merges PR #42',
            auditEvent: 'repo.write',
          },
        });
      }
      if (path === `/api/confirmations/${CNF}/accept`) return json({ id: CNF, confirmed: true });
      if (path === '/api/hub/releases/merge') {
        return json({
          repo: 'example-org/example-fleet',
          number: 42,
          sha: SHA,
          merged: true,
          queued: false,
          url: 'https://github.com/example-org/example-fleet/pull/42',
          mergeClass: 'class_b',
        });
      }
      return json({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const opts = { baseUrl: 'https://control.example.test', humanToken: HUMAN, fetchImpl };
    const p = await previewReleaseMerge(opts, { number: 42, sha: SHA });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const c = await confirmReleaseMerge(opts, {
      confirmationId: p.data.confirmationId,
      repo: p.data.repo,
      number: 42,
      sha: SHA,
    });
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.data.merged).toBe(true);
    expect(calls).toEqual([
      '/api/confirmations',
      `/api/confirmations/${CNF}/accept`,
      '/api/hub/releases/merge',
    ]);
  });

  it('refuses invalid auto-update inputs and runs read -> preview -> accept -> update with human token only', async () => {
    expect(
      await previewReleaseAutoUpdate({ humanToken: HUMAN }, { mode: 'invalid' }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(
      await previewReleaseAutoUpdate({ humanToken: HUMAN }, { mode: 'off', autoMerge: true }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(await previewReleaseAutoUpdate({ humanToken: null }, { mode: 'tagged' })).toMatchObject({
      ok: false,
      status: 401,
      reauth: true,
    });

    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (path === '/api/hub/releases/auto-update' && (init?.method ?? 'GET') === 'GET') {
        return json({
          mode: 'off',
          autoMerge: false,
          deploymentTier: 'production',
          allowedModes: ['off', 'tagged'],
          configured: false,
        });
      }
      if (path === '/api/confirmations') {
        return json({
          id: CNF,
          expiresAt: Date.now() + 300_000,
          preview: {
            mode: 'tagged',
            autoMerge: true,
            previousMode: 'off',
            previousAutoMerge: false,
            deploymentTier: 'production',
            effect: 'Enables signed v* auto-update.',
            auditEvent: 'release.auto-update.updated',
          },
        });
      }
      if (path === `/api/confirmations/${CNF}/accept`) return json({ id: CNF, confirmed: true });
      if (path === '/api/hub/releases/auto-update' && init?.method === 'POST') {
        return json({
          mode: 'tagged',
          autoMerge: true,
          deploymentTier: 'production',
          allowedModes: ['off', 'tagged'],
          configured: true,
          updatedBy: 'human:admin@example.test',
          updatedAt: '2026-12-18T12:00:00Z',
        });
      }
      return json({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const opts = { baseUrl: 'https://control.example.test', humanToken: HUMAN, fetchImpl };
    const r = await readReleaseAutoUpdate(opts);
    expect(r.ok && r.data.mode).toBe('off');

    const p = await previewReleaseAutoUpdate(opts, { mode: 'tagged', autoMerge: true });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const c = await confirmReleaseAutoUpdate(opts, {
      confirmationId: p.data.confirmationId,
      mode: 'tagged',
      autoMerge: true,
    });
    expect(c.ok && c.data.mode).toBe('tagged');
    expect(c.ok && c.data.autoMerge).toBe(true);
    expect(calls).toEqual([
      'GET /api/hub/releases/auto-update',
      'POST /api/confirmations',
      `POST /api/confirmations/${CNF}/accept`,
      'POST /api/hub/releases/auto-update',
    ]);
  });
});

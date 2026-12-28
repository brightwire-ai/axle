import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ObjectBucket, ObjectFile } from '@/lib/objects';

const bucketState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  getFilesError: null as Error | null,
  existsError: null as Error | null,
}));

function makeFakeFile(name: string): ObjectFile {
  return {
    name,
    async exists() {
      if (bucketState.existsError) throw bucketState.existsError;
      return [bucketState.files.has(name)];
    },
    async download() {
      const text = bucketState.files.get(name);
      if (text === undefined) {
        throw Object.assign(new Error(`Not found: ${name}`), { code: 404 });
      }
      return [Buffer.from(text, 'utf-8')];
    },
    async save(data: string | Buffer) {
      bucketState.files.set(name, typeof data === 'string' ? data : data.toString('utf-8'));
    },
    async delete() {
      bucketState.files.delete(name);
    },
    async getMetadata() {
      return [{ name }];
    },
    async move(destination: string) {
      const existing = bucketState.files.get(name);
      if (existing !== undefined) {
        bucketState.files.set(destination, existing);
        bucketState.files.delete(name);
      }
    },
  };
}

const fakeBucket: ObjectBucket = {
  name: 'test-dashboards-bucket',
  file: (key: string) => makeFakeFile(key),
  async getFiles({ prefix }: { prefix: string }) {
    if (bucketState.getFilesError) throw bucketState.getFilesError;
    const matched = [...bucketState.files.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((k) => makeFakeFile(k));
    return [matched];
  },
};

vi.mock('@/lib/objects', () => ({
  getDashboardsBucket: () => fakeBucket,
  withObjectRetry: async <T>(fn: () => Promise<T>) => fn(),
}));

import {
  getDefaultHubDashboard,
  loadDefaultHubDashboards,
  resetDefaultHubDashboardsCacheForTests,
} from '@/lib/dashboards/defaults';
import {
  deleteDashboard,
  getDashboard,
  listDashboards,
  listPublicDashboards,
  putDashboard,
} from '@/lib/dashboards/store';

function minimalV2(overrides: {
  id: string;
  section: string;
  title: string;
  visibility?: 'shared' | 'private';
  owner?: string;
  updatedAt?: string;
}) {
  return {
    schema: 'pulse.dashboard.v2' as const,
    id: overrides.id,
    section: overrides.section,
    title: overrides.title,
    visibility: overrides.visibility ?? 'shared',
    ...(overrides.owner ? { owner: overrides.owner } : {}),
    updatedAt: overrides.updatedAt ?? '2026-10-10T00:00:00Z',
    blocks: [
      {
        id: 'tbl',
        type: 'table' as const,
        columns: [{ field: 'name', label: 'Name' }],
        dataSource: { ref: 'fleet-health', query: { select: [{ col: 'name' }] } },
      },
    ],
  };
}

describe('built-in default hub dashboards', () => {
  const savedEnv = { ...process.env };
  const tempDirs: string[] = [];

  afterEach(() => {
    process.env = { ...savedEnv };
    bucketState.files.clear();
    bucketState.getFilesError = null;
    bucketState.existsError = null;
    resetDefaultHubDashboardsCacheForTests();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function enableHubV2() {
    process.env.PULSE_MODE = 'hub';
    process.env.FEATURE_DASHBOARDS = 'true';
    process.env.FEATURE_DASHBOARDS_V2 = 'true';
  }

  it('loads exactly ops/fleet-health and finance/cost-command in hub mode with dashboardsV2', () => {
    enableHubV2();
    const defaults = loadDefaultHubDashboards();
    expect(defaults.map((d) => `${d.section}/${d.id}`)).toEqual([
      'ops/fleet-health',
      'finance/cost-command',
    ]);
    for (const d of defaults) {
      expect(d.schema).toBe('pulse.dashboard.v2');
      expect(d.visibility).toBe('shared');
    }
    expect(getDefaultHubDashboard('ops', 'project-command')).toBeNull();
  });

  it('supports PULSE_DEFAULT_HUB_DASHBOARDS_DIR override and skips invalid files', () => {
    enableHubV2();
    const dir = mkdtempSync(join(tmpdir(), 'pulse-hub-defaults-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'shared/ops'), { recursive: true });
    mkdirSync(join(dir, 'shared/finance'), { recursive: true });
    writeFileSync(
      join(dir, 'shared/ops/fleet-health.json'),
      JSON.stringify(
        minimalV2({ id: 'fleet-health', section: 'ops', title: 'Custom Built-in Fleet' }),
      ),
    );
    writeFileSync(join(dir, 'shared/finance/cost-command.json'), '{not-valid-json');
    process.env.PULSE_DEFAULT_HUB_DASHBOARDS_DIR = dir;

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const defaults = loadDefaultHubDashboards();
      expect(defaults.map((d) => `${d.section}/${d.id}:${d.title}`)).toEqual([
        'ops/fleet-health:Custom Built-in Fleet',
      ]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('listDashboards merges built-in defaults with bucket dashboards in hub mode + dashboardsV2', async () => {
    enableHubV2();
    const custom = minimalV2({
      id: 'custom-board',
      section: 'ops',
      title: 'Custom Ops Board',
      updatedAt: '2026-10-12T00:00:00Z',
    });
    bucketState.files.set('dashboards/shared/ops/custom-board.json', JSON.stringify(custom));

    const { items, sections } = await listDashboards('user-1');
    expect(sections).toEqual(['finance', 'ops']);
    expect(
      items.map((i) => ({ key: `${i.section}/${i.id}`, builtIn: Boolean(i.builtIn) })),
    ).toEqual([
      { key: 'ops/custom-board', builtIn: false },
      { key: 'ops/fleet-health', builtIn: true },
      { key: 'finance/cost-command', builtIn: true },
    ]);
  });

  it('listDashboards returns built-ins even if bucket listing fails with a 404 missing prefix', async () => {
    enableHubV2();
    bucketState.getFilesError = Object.assign(new Error('Prefix not found'), { code: 404 });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { items, sections } = await listDashboards('user-1');
      expect(sections).toEqual(['finance', 'ops']);
      expect(items.map((i) => `${i.section}/${i.id}`)).toEqual([
        'ops/fleet-health',
        'finance/cost-command',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('bucket object overrides built-in default in both listDashboards and getDashboard', async () => {
    enableHubV2();
    const override = minimalV2({
      id: 'fleet-health',
      section: 'ops',
      title: 'Overridden Fleet Health',
      updatedAt: '2026-10-15T00:00:00Z',
    });
    bucketState.files.set('dashboards/shared/ops/fleet-health.json', JSON.stringify(override));

    const { items } = await listDashboards('user-1');
    const fleetItems = items.filter((i) => i.section === 'ops' && i.id === 'fleet-health');
    expect(fleetItems).toHaveLength(1);
    expect(fleetItems[0].title).toBe('Overridden Fleet Health');
    expect(fleetItems[0].builtIn).toBeUndefined();

    // The non-overridden built-in is still included.
    const costItems = items.filter((i) => i.section === 'finance' && i.id === 'cost-command');
    expect(costItems).toHaveLength(1);
    expect(costItems[0].builtIn).toBe(true);

    const doc = await getDashboard('shared', 'ops', 'fleet-health', 'user-1');
    expect(doc?.title).toBe('Overridden Fleet Health');
  });

  it('getDashboard falls back to built-in default for shared dashboards only', async () => {
    enableHubV2();

    const sharedDoc = await getDashboard('shared', 'finance', 'cost-command', 'user-1');
    expect(sharedDoc).not.toBeNull();
    expect(sharedDoc?.id).toBe('cost-command');
    expect(sharedDoc?.section).toBe('finance');

    // Private dashboards never fall back to built-in hub defaults.
    const privateDoc = await getDashboard('private', 'finance', 'cost-command', 'user-1');
    expect(privateDoc).toBeNull();

    // Unknown shared dashboards return null.
    const unknownDoc = await getDashboard('shared', 'ops', 'does-not-exist', 'user-1');
    expect(unknownDoc).toBeNull();
  });

  it('private dashboard with same section/id does not suppress shared built-in default', async () => {
    enableHubV2();
    const priv = minimalV2({
      id: 'fleet-health',
      section: 'ops',
      title: 'My Private Draft',
      visibility: 'private',
      owner: 'user-1',
    });
    bucketState.files.set('dashboards/private/user-1/ops/fleet-health.json', JSON.stringify(priv));

    const { items } = await listDashboards('user-1');
    expect(
      items
        .filter((i) => i.id === 'fleet-health')
        .map((i) => i.visibility)
        .sort(),
    ).toEqual(['private', 'shared']);
  });

  it('excludes built-in defaults in spoke mode', async () => {
    process.env.PULSE_MODE = 'spoke';
    process.env.FEATURE_DASHBOARDS = 'true';
    process.env.FEATURE_DASHBOARDS_V2 = 'true';

    expect(loadDefaultHubDashboards()).toEqual([]);
    expect(await listDashboards('user-1')).toEqual({ items: [], sections: [] });
    expect(await getDashboard('shared', 'ops', 'fleet-health', 'user-1')).toBeNull();
  });

  it('excludes built-in defaults when dashboardsV2 is false', async () => {
    process.env.PULSE_MODE = 'hub';
    process.env.FEATURE_DASHBOARDS = 'true';
    process.env.FEATURE_DASHBOARDS_V2 = 'false';

    expect(loadDefaultHubDashboards()).toEqual([]);
    expect(await listDashboards('user-1')).toEqual({ items: [], sections: [] });
    expect(await getDashboard('shared', 'ops', 'fleet-health', 'user-1')).toBeNull();
  });

  it('never leaks built-in defaults into public dashboards list', async () => {
    enableHubV2();
    expect(await listPublicDashboards()).toEqual([]);
  });

  it('saving an override writes to the bucket and deleting it reverts to the built-in default', async () => {
    enableHubV2();
    const override = minimalV2({
      id: 'fleet-health',
      section: 'ops',
      title: 'Hub Custom Fleet Health',
    });
    await putDashboard(override, 'admin-1');
    expect((await getDashboard('shared', 'ops', 'fleet-health', 'admin-1'))?.title).toBe(
      'Hub Custom Fleet Health',
    );

    // Deleting removes the bucket override and falls back to the built-in default.
    expect(await deleteDashboard('shared', 'ops', 'fleet-health', 'admin-1')).toBe(true);
    expect((await getDashboard('shared', 'ops', 'fleet-health', 'admin-1'))?.title).toBe(
      'Fleet health',
    );

    // Deleting again when only the built-in default exists returns false (cannot delete built-in).
    expect(await deleteDashboard('shared', 'ops', 'fleet-health', 'admin-1')).toBe(false);
  });
});

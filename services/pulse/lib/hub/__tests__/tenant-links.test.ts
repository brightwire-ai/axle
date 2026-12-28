import { describe, expect, it } from 'vitest';
import {
  boardHref,
  expandTenantLink,
  isTenantLinkTemplate,
  tenantBoardHref,
  tenantLinks,
} from '../tenant-links';

const TEMPLATES = {
  pulse: 'https://{slug}-pulse.axle.example',
  boards: 'https://{slug}-boards.axle.example/',
  threads: 'https://{slug}-threads.axle.example',
};

describe('tenant link templates', () => {
  it('expands the slug into each template and drops a trailing slash', () => {
    expect(tenantLinks(TEMPLATES, 'brightwire')).toEqual({
      pulse: 'https://brightwire-pulse.axle.example',
      boards: 'https://brightwire-boards.axle.example',
      threads: 'https://brightwire-threads.axle.example',
    });
    expect(expandTenantLink('https://pulse.axle.example/t/{slug}', 'tenant-a-energy')).toBe(
      'https://pulse.axle.example/t/tenant-a-energy',
    );
  });

  it('rejects unsafe templates', () => {
    for (const t of [
      'http://{slug}-pulse.axle.example',
      'javascript:alert(1)//{slug}',
      'https://pulse.axle.example',
      'https://{slug}-pulse.axle.example?next=x',
      'https://{slug}-pulse.axle.example#frag',
      'https://user@{slug}-pulse.axle.example',
      'https://{slug}.{slug}.axle.example',
      '//{slug}-pulse.axle.example',
      '',
    ]) {
      expect(isTenantLinkTemplate(t), t).toBe(false);
      expect(expandTenantLink(t, 'brightwire'), t).toBeNull();
    }
    expect(isTenantLinkTemplate(42)).toBe(false);
  });

  it('refuses a slug that is not a Control API slug', () => {
    for (const s of ['', 'Brightwire', 'evil.example/x', 'a', '../x'])
      expect(expandTenantLink(TEMPLATES.pulse, s), s).toBeNull();
  });

  it('gives no links when nothing is configured', () => {
    expect(tenantLinks(undefined, 'brightwire')).toEqual({
      pulse: null,
      boards: null,
      threads: null,
    });
    expect(tenantLinks({ pulse: TEMPLATES.pulse }, 'brightwire')).toEqual({
      pulse: 'https://brightwire-pulse.axle.example',
      boards: null,
      threads: null,
    });
    expect(tenantBoardHref({}, 'brightwire', '1874')).toBeNull();
  });

  it('links a numeric board id under the boards base only', () => {
    expect(tenantBoardHref(TEMPLATES, 'brightwire', '1874')).toBe(
      'https://brightwire-boards.axle.example/boards/1874',
    );
    expect(boardHref('https://boards.axle.example/', '1874')).toBe(
      'https://boards.axle.example/boards/1874',
    );
    expect(boardHref('https://boards.axle.example', '../admin')).toBeNull();
    expect(boardHref('https://boards.axle.example', '')).toBeNull();
    expect(boardHref('https://boards.axle.example', 1874)).toBeNull();
    expect(boardHref('http://boards.axle.example', '1874')).toBeNull();
    expect(boardHref(null, '1874')).toBeNull();
  });
});

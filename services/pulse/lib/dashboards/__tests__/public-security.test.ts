import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isSafeMarkdownHref,
  sanitizeMarkdownSource,
} from '@/components/dashboards/panels/markdown-panel';
import { mintShareToken } from '@/lib/dashboards/share-token';
import { isValidShareToken } from '@/lib/dashboards/store';
import { publicError } from '@/lib/public-response';

const REPO = process.cwd();

/** Recursively collect .ts/.tsx files under a dir. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const s = statSync(p);
    if (s.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
      out.push(p);
    }
  }
  return out;
}

describe('public surface security', () => {
  it('public route handlers never import auth or hub clients', () => {
    // The unauthenticated /api/public + /public handlers must only touch
    // the dashboards store (GCS public read) + dataset/DuckDB query path.
    // They must NOT be able to reach auth, the hub, or privileged clients.
    const publicApiDir = join(REPO, 'app', 'api', 'public');
    const publicPageDir = join(REPO, 'app', 'public');
    const files = [...walk(publicApiDir), ...walk(publicPageDir)];
    expect(files.length).toBeGreaterThan(0);

    const FORBIDDEN = [
      '@/lib/auth', // no session/authz in the unauthenticated surface
      'lib/auth-types',
      'fleet', // fleet-api / fleet-topology / fleet-matrix
      'planka',
      'billing-api',
      'litellm',
      'model-router-fleet',
      'model-usage-db',
      'k8s-client',
      'secret-store',
      'secret-field',
    ];

    const violations: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      // only inspect import/require lines
      const importLines = src
        .split('\n')
        .filter((l) => /^\s*(import|export)\b.*from\s+['"]/.test(l) || /require\(/.test(l));
      for (const line of importLines) {
        for (const bad of FORBIDDEN) {
          if (line.includes(bad)) {
            violations.push(
              `${
                // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
                file.replace(REPO + '/', '')
              }: ${line.trim()}`,
            );
          }
        }
      }
    }
    expect(violations, `forbidden imports on public surface:\n${violations.join('\n')}`).toEqual(
      [],
    );
  });

  it('markdown sanitizer strips angle-bracket tags (no raw html/script)', () => {
    const evil =
      '### Hi\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n<iframe src="//evil"></iframe>\nnormal **bold**';
    const clean = sanitizeMarkdownSource(evil);
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/<img/i);
    expect(clean).not.toMatch(/<iframe/i);
    expect(clean).not.toContain('</script>');
    // legit markdown text preserved
    expect(clean).toContain('### Hi');
    expect(clean).toContain('**bold**');
  });

  it('markdown sanitizer handles non-string input', () => {
    // @ts-expect-error runtime guard test
    expect(sanitizeMarkdownSource(null)).toBe('');
  });

  it('minted share tokens match the strict token charset', () => {
    for (let i = 0; i < 50; i++) {
      const t = mintShareToken();
      expect(isValidShareToken(t)).toBe(true);
      expect(t).toMatch(/^[A-Za-z0-9_-]{20,64}$/);
    }
  });

  it('minted tokens are unique (128-bit entropy)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(mintShareToken());
    expect(seen.size).toBe(200);
  });

  it('public error bodies only expose a fixed safe message set', () => {
    // Any attempt to smuggle an internal detail collapses to a generic message.
    const leak =
      'gs://example-tenant-datasets/datasets/secret/x.csv token=abc123 at /app/lib/x.ts:42';
    const res = publicError(500, leak);
    return res.json().then((body: { error: string }) => {
      expect(body.error).toBe('Invalid request');
      expect(body.error).not.toContain('gs://');
      expect(body.error).not.toContain('token=');
      expect(body.error).not.toContain('/app/');
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    });
  });

  it('publicError preserves known safe codes', async () => {
    for (const [status, msg] of [
      [404, 'Not found'],
      [401, 'Unauthorized'],
      [403, 'Forbidden'],
      [429, 'Too many requests'],
    ] as const) {
      const res = publicError(status, msg);
      const body = (await res.json()) as { error: string };
      expect(res.status).toBe(status);
      expect(body.error).toBe(msg);
    }
  });
});

describe('markdown link href allowlist', () => {
  it('allows http(s) and same-origin paths', () => {
    expect(isSafeMarkdownHref('/docs')).toBe(true);
    expect(isSafeMarkdownHref('/dashboards/models/model-evaluation?v=shared')).toBe(true);
    expect(isSafeMarkdownHref('https://docs.example.com/docs')).toBe(true);
    expect(isSafeMarkdownHref('http://example.com/x')).toBe(true);
  });
  it('rejects javascript and protocol-relative', () => {
    expect(isSafeMarkdownHref('javascript:alert(1)')).toBe(false);
    expect(isSafeMarkdownHref('//evil.example')).toBe(false);
    expect(isSafeMarkdownHref('data:text/html,x')).toBe(false);
    expect(isSafeMarkdownHref('')).toBe(false);
  });
});

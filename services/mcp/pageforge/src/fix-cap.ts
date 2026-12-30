/**
 * Hard 3-iteration render-fix cap per (tenant, assetKey) (PageForge 2.0 §4.5).
 *
 * Tracks consecutive failing `pageforge_diagram_render` / `pageforge_mermaid_render`
 * attempts. Resets immediately on a passing render or after TTL expiry. On attempt 4
 * after 3 consecutive failures, callers must return `isError: true` with
 * `verdict: "ESCALATE"` without calling Control API again.
 */

export const MAX_FIX_ITERATIONS = 3;
export const DEFAULT_FIX_CAP_TTL_MS = 30 * 60_000;
const MAX_TRACKED_KEYS = 1000;

interface CapEntry {
  failures: number;
  lastDefectCodes: string[];
  updatedAt: number;
}

export interface EscalationDecision {
  blocked: true;
  verdict: 'ESCALATE';
  iteration: number;
  maxIterations: number;
  assetKey: string;
  defectCodes: string[];
}

export interface AllowedDecision {
  blocked: false;
  nextIteration: number;
  maxIterations: number;
  assetKey: string;
}

export interface RecordedOutcome {
  iteration: number;
  maxIterations: number;
  verdict: 'PASS' | 'FIX';
  defectCodes: string[];
  assetKey: string;
}

export function normalizeAssetKey(kind: 'diagrams' | 'mermaid', rawKey?: string | null): string {
  const cleaned = String(rawKey ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned ? `${kind}:${cleaned}` : `${kind}:draft`;
}

export function extractDefectCodes(summary: unknown, checks: unknown): string[] {
  const codes = new Set<string>();
  if (Array.isArray(checks)) {
    for (const item of checks) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const severity = typeof rec.severity === 'string' ? rec.severity.toLowerCase() : '';
      const status = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
      const failed =
        rec.ok === false || severity === 'error' || status === 'fail' || status === 'error';
      if (!failed) continue;
      const code =
        typeof rec.code === 'string' && rec.code.trim()
          ? rec.code.trim()
          : typeof rec.id === 'string' && rec.id.trim()
            ? rec.id.trim()
            : typeof rec.name === 'string' && rec.name.trim()
              ? rec.name.trim()
              : 'render_error';
      codes.add(code.slice(0, 64));
    }
  }
  if (codes.size === 0 && summary && typeof summary === 'object') {
    const s = summary as Record<string, unknown>;
    if (typeof s.errors === 'number' && s.errors > 0) {
      codes.add('geometry_error');
    }
  }
  return [...codes];
}

export function isRenderFailure(summary: unknown, checks: unknown): boolean {
  if (summary && typeof summary === 'object') {
    const s = summary as Record<string, unknown>;
    if (typeof s.errors === 'number' && s.errors > 0) return true;
    if (s.ok === false) return true;
  }
  if (Array.isArray(checks)) {
    for (const item of checks) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const severity = typeof rec.severity === 'string' ? rec.severity.toLowerCase() : '';
      const status = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
      if (rec.ok === false || severity === 'error' || status === 'fail' || status === 'error') {
        return true;
      }
    }
  }
  return false;
}

export class RenderFixCap {
  private readonly entries = new Map<string, CapEntry>();
  private readonly maxIterations: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { maxIterations?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxIterations = opts.maxIterations ?? MAX_FIX_ITERATIONS;
    this.ttlMs = opts.ttlMs ?? DEFAULT_FIX_CAP_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private compositeKey(tenant: string, assetKey: string): string {
    return `${tenant}\0${assetKey}`;
  }

  private pruneExpired(nowMs: number): void {
    for (const [k, entry] of this.entries) {
      if (nowMs - entry.updatedAt > this.ttlMs) {
        this.entries.delete(k);
      }
    }
    if (this.entries.size > MAX_TRACKED_KEYS) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const toDrop = this.entries.size - MAX_TRACKED_KEYS;
      for (let i = 0; i < toDrop; i += 1) {
        const entry = oldest[i];
        if (entry) this.entries.delete(entry[0]);
      }
    }
  }

  private getActive(tenant: string, assetKey: string): CapEntry | null {
    const k = this.compositeKey(tenant, assetKey);
    const entry = this.entries.get(k);
    if (!entry) return null;
    if (this.now() - entry.updatedAt > this.ttlMs) {
      this.entries.delete(k);
      return null;
    }
    return entry;
  }

  check(tenant: string, assetKey: string): AllowedDecision | EscalationDecision {
    const active = this.getActive(tenant, assetKey);
    if (active && active.failures >= this.maxIterations) {
      return {
        blocked: true,
        verdict: 'ESCALATE',
        iteration: active.failures + 1,
        maxIterations: this.maxIterations,
        assetKey,
        defectCodes: [...active.lastDefectCodes],
      };
    }
    return {
      blocked: false,
      nextIteration: (active?.failures ?? 0) + 1,
      maxIterations: this.maxIterations,
      assetKey,
    };
  }

  recordPass(tenant: string, assetKey: string): RecordedOutcome {
    const active = this.getActive(tenant, assetKey);
    const iteration = (active?.failures ?? 0) + 1;
    this.entries.delete(this.compositeKey(tenant, assetKey));
    return {
      iteration,
      maxIterations: this.maxIterations,
      verdict: 'PASS',
      defectCodes: [],
      assetKey,
    };
  }

  recordFailure(tenant: string, assetKey: string, defectCodes: string[]): RecordedOutcome {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const active = this.getActive(tenant, assetKey);
    const failures = (active?.failures ?? 0) + 1;
    const normalizedCodes = defectCodes.length > 0 ? defectCodes.slice(0, 16) : ['render_error'];
    this.entries.set(this.compositeKey(tenant, assetKey), {
      failures,
      lastDefectCodes: normalizedCodes,
      updatedAt: nowMs,
    });
    return {
      iteration: failures,
      maxIterations: this.maxIterations,
      verdict: 'FIX',
      defectCodes: normalizedCodes,
      assetKey,
    };
  }

  reset(tenant: string, assetKey?: string): void {
    if (assetKey !== undefined) {
      this.entries.delete(this.compositeKey(tenant, assetKey));
      return;
    }
    const prefix = `${tenant}\0`;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }
}

/**
 * Active runtime specialists, read from the control API.
 *
 * The fleet persona list stays the floor. This cache adds ids the spoke's main agent
 * created, so a per-seat SharePoint or Drive client (header X-Axle-Persona) is accepted
 * without a fleet pull request per specialist. Unset URL means the cache is not constructed
 * and decidePersona sees no extras. A failed read keeps the last good list for that tenant
 * (none, until one read succeeds) and is remembered for the TTL. An unknown persona stays
 * refused. The failure is not retried on the next MCP call: the platform default-deny drops
 * this fetch until the control-api ingress allow admits the gateway, and undici's 10s
 * connect timeout would otherwise sit on every tools/call.
 */

import { PERSONA_RE } from './policy.js';

const SLUG_RE = /^[a-z][a-z0-9-]{0,40}$/;
const SERVER_RE = /^[a-z][a-z0-9-]{0,40}$/;

/** Short of undici's 10s connect timeout. An in-cluster GET that is allowed answers in well under this. */
const DEFAULT_TIMEOUT_MS = 2_000;

export type DomainExclusivity = 'exclusive-write' | 'exclusive-all';

export interface SpecialistClaim {
  specialistId: string;
  domain: string;
  server: string;
  exclusivity: DomainExclusivity;
  draftDeletes?: boolean;
}

export interface RosterSnapshot {
  status: 'ok' | 'stale' | 'unavailable';
  ids: string[];
  claims: SpecialistClaim[];
  warm: boolean;
  staleCount: number;
}

interface CacheEntry {
  at: number;
  warm: boolean;
  stale: boolean;
  staleCount: number;
  ids: string[];
  claims: SpecialistClaim[];
}

function parseClaims(specialistId: string, raw: unknown): SpecialistClaim[] {
  if (!Array.isArray(raw)) return [];
  const out: SpecialistClaim[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (
      typeof o.domain !== 'string' ||
      !SERVER_RE.test(o.domain) ||
      typeof o.server !== 'string' ||
      !SERVER_RE.test(o.server) ||
      (o.exclusivity !== 'exclusive-write' && o.exclusivity !== 'exclusive-all')
    ) {
      continue;
    }
    out.push({
      specialistId,
      domain: o.domain,
      server: o.server,
      exclusivity: o.exclusivity,
      ...(typeof o.draftDeletes === 'boolean' ? { draftDeletes: o.draftDeletes } : {}),
    });
  }
  return out;
}

export class SpecialistRoster {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<RosterSnapshot>>();

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly ttlMs = 30_000,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  async ids(tenant: string): Promise<string[]> {
    return (await this.snapshot(tenant)).ids;
  }

  async snapshot(tenant: string): Promise<RosterSnapshot> {
    if (!SLUG_RE.test(tenant)) {
      return { status: 'unavailable', ids: [], claims: [], warm: false, staleCount: 0 };
    }
    const t = this.now();
    const hit = this.cache.get(tenant);
    if (hit && t - hit.at < this.ttlMs) return this.toSnapshot(hit);
    const pending = this.inflight.get(tenant);
    if (pending) return pending;
    const job = this.refresh(tenant, hit ?? null, t);
    this.inflight.set(tenant, job);
    try {
      return await job;
    } finally {
      if (this.inflight.get(tenant) === job) this.inflight.delete(tenant);
    }
  }

  private toSnapshot(entry: CacheEntry): RosterSnapshot {
    return {
      status: entry.warm ? (entry.stale ? 'stale' : 'ok') : 'unavailable',
      ids: entry.ids,
      claims: entry.claims,
      warm: entry.warm,
      staleCount: entry.staleCount,
    };
  }

  private async refresh(
    tenant: string,
    previous: CacheEntry | null,
    at: number,
  ): Promise<RosterSnapshot> {
    const url = `${this.baseUrl.replace(/\/$/, '')}/api/tenants/${tenant}/specialists?status=active`;
    try {
      const res = await this.fetchImpl(url, {
        headers: { authorization: `Bearer ${this.token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        return this.rememberFailure(tenant, previous, at, `HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        specialists?: Array<{ id?: unknown; status?: unknown; claimedDomains?: unknown }>;
      };
      const ids: string[] = [];
      const claims: SpecialistClaim[] = [];
      for (const row of body?.specialists ?? []) {
        if (row?.status === 'active' && typeof row.id === 'string' && PERSONA_RE.test(row.id)) {
          ids.push(row.id);
          claims.push(...parseClaims(row.id, row.claimedDomains));
        }
      }
      const entry: CacheEntry = { at, warm: true, stale: false, staleCount: 0, ids, claims };
      this.cache.set(tenant, entry);
      return this.toSnapshot(entry);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.rememberFailure(tenant, previous, at, message.slice(0, 160));
    }
  }

  /**
   * Keep the last good list/claims (if warm) or stay unavailable (cold start) until the TTL.
   * Increments staleCount and emits a structured staleness metric log for alerting (PRD F10/D5).
   */
  private rememberFailure(
    tenant: string,
    previous: CacheEntry | null,
    at: number,
    error: string,
  ): RosterSnapshot {
    const warm = previous?.warm === true;
    const staleCount = (previous?.staleCount ?? 0) + 1;
    const entry: CacheEntry = {
      at,
      warm,
      stale: warm,
      staleCount,
      ids: warm && previous ? previous.ids : [],
      claims: warm && previous ? previous.claims : [],
    };
    this.cache.set(tenant, entry);
    console.error(
      JSON.stringify({
        type: 'axle.gateway',
        level: 'warn',
        msg: warm
          ? 'specialist roster refresh failed; retaining warm cache until the ttl'
          : 'specialist roster refresh failed on cold start; roster unavailable until the ttl',
        metric: 'axle_gateway_roster_stale_total',
        tenant,
        warm,
        staleCount,
        error,
      }),
    );
    return this.toSnapshot(entry);
  }
}

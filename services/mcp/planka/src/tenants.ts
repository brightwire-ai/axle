/**
 * Per-tenant credential selection for mcp-planka (`credsFor()` pattern).
 *
 * slug -> { apiUrl, apiKey }. The slug is resolved by the gateway (see
 * tenant-header.ts); credentials are looked up from the RESOLVED slug only,
 * never from a caller-supplied value. A tenant with no credentials fails
 * closed: it can never fall through to another tenant.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR   directory of files `<slug>__API_KEY` (Secret synced by
 *                          ExternalSecret from int--planka--<slug>--API_KEY) and, per persona
 *                          (plan C13), `<slug>__<PERSONA>_API_KEY` from
 *                          int--planka--<slug>--<PERSONA>_API_KEY (PERSONA = persona id upper-cased,
 *                          `-` -> `_`; e.g. sophia-marketing -> SOPHIA_MARKETING)
 *   PLANKA_URL_TEMPLATE    e.g. http://planka.spoke-{slug}.svc.cluster.local:1337/api
 *                          (the tenant's Planka module; a `<slug>__URL` file overrides)
 *   PLANKA__<SLUG>__URL / PLANKA__<SLUG>__KEY   env fallback for local runs and tests
 *   PLANKA__<SLUG>__PERSONA__<PERSONA>__KEY       env fallback for a persona key
 *   `<slug>__SEAT_<ID>_API_KEY` (int--planka--<slug>--SEAT_<ID>_API_KEY): a runtime specialist's own key
 *                          (runtime-specialists D13), minted by the Control API on an approved opt-in. Its own
 *                          name space: never read as a pack persona key, never the tenant key, and re-read from
 *                          the mounted file on each call so a rotation or a revoke needs no restart.
 *                          `SEAT_ADMIN_API_KEY` is the Control API's provisioner key and is never loaded here.
 *   PLANKA__<SLUG>__SEAT__<ID>__KEY                env fallback for a seat key (tests, local runs)
 *
 * A tenant is configured when it has a URL and at least one key: the tenant key, a persona key or a hub admin's key.
 * A fresh install (Azure, 2026-10) never mints the legacy tenant key; the Planka identities hook mints only persona
 * keys (int--planka--<slug>--MAIN_API_KEY, ...). Requiring the tenant key left such a tenant unconfigured
 * (tenantsConfigured 0 on EC) and every persona call failed "Planka not configured". A call without a persona on a
 * tenant that has no tenant key still fails closed, before any upstream request.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const HUMAN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

/**
 * Same id as services/control-api/src/hub-planka-contract.js humanPlankaKeyId.
 * File `<slug>__<id>_API_KEY` from int--planka--<slug>--<id>_API_KEY.
 */
export function humanPlankaKeyId(email: string): string {
  const normalized = String(email || '')
    .trim()
    .toLowerCase();
  if (!HUMAN_EMAIL_RE.test(normalized))
    throw new Error('hub admin email is not usable as a Planka binding');
  const local = normalized
    .slice(0, normalized.lastIndexOf('@'))
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  if (!local) throw new Error('hub admin email is not usable as a Planka binding');
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 8).toUpperCase();
  return `HUMAN_${local.toUpperCase()}_${hash}`;
}

export interface TenantCreds {
  slug: string;
  apiUrl: string;
  apiKey: string;
  /** Persona whose own key `apiKey` is, or null for the tenant's key (plan C13). */
  persona?: string | null;
  /** Persona keys of this tenant by persona env key (SOPHIA_MARKETING -> key); never returned to callers. */
  personaKeys?: Record<string, string>;
  /** Per-hub-admin keys by humanPlankaKeyId (HUMAN_CASEY_<HASH> -> key). Never the tenant key. */
  humanKeys?: Record<string, string>;
  /** Runtime specialist seat keys by seat env key (MARKETING -> key); never returned to callers. */
  seatKeys?: Record<string, string>;
  /** Dedicated non-human sweep identity key (`<slug>__SWEEP_API_KEY`); never a persona key. */
  sweepKey?: string;
  /** True when `apiKey` is a runtime specialist seat's own key. */
  seat?: boolean;
  /** True when `apiKey` is the dedicated non-human sweep identity's own key. */
  sweep?: boolean;
}

const SEAT_FILE_RE = /^SEAT_([A-Z0-9][A-Z0-9_]*)_API_KEY$/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
/** The Control API's provisioner key shares the tenant's credential prefix; it is never a caller key. */
const SEAT_ADMIN = 'SEAT_ADMIN_API_KEY';
/** Dedicated non-human sweep credential slot (issue #1490); never a persona key or fallback. */
const SWEEP_FILE = 'SWEEP_API_KEY';

export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function urlFromTemplate(template: string | undefined, slug: string): string {
  return (template ?? '')
    .replace(/\{slug\}/g, slug)
    .trim()
    .replace(/\/+$/, '');
}

export function loadTenantCreds(
  env: NodeJS.ProcessEnv,
  slugs: Iterable<string>,
): Map<string, TenantCreds> {
  const m = new Map<string, TenantCreds>();
  for (const slug of slugs) {
    const k = slugEnvKey(slug);
    const apiUrl = (env[`PLANKA__${k}__URL`] ?? urlFromTemplate(env.PLANKA_URL_TEMPLATE, slug))
      .trim()
      .replace(/\/+$/, '');
    const apiKey = (env[`PLANKA__${k}__KEY`] ?? '').trim();
    const sweepKey = (env[`PLANKA__${k}__SWEEP__KEY`] ?? '').trim();
    const personaKeys: Record<string, string> = {};
    const humanKeys: Record<string, string> = {};
    const prefix = `PLANKA__${k}__PERSONA__`;
    const humanPrefix = `PLANKA__${k}__HUMAN__`;
    const seatKeys: Record<string, string> = {};
    const seatPrefix = `PLANKA__${k}__SEAT__`;
    for (const [name, v] of Object.entries(env)) {
      const sm = name.startsWith(seatPrefix)
        ? /^([A-Z0-9][A-Z0-9_]*)__KEY$/.exec(name.slice(seatPrefix.length))
        : null;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (sm && sm[1] !== 'ADMIN' && v?.trim()) seatKeys[sm[1]!] = v.trim();
      const mm = name.startsWith(prefix)
        ? /^([A-Z0-9_]+)__KEY$/.exec(name.slice(prefix.length))
        : null;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (mm && mm[1] !== 'SWEEP' && v?.trim()) personaKeys[mm[1]!] = v.trim();
      if (name.startsWith(humanPrefix) && name.endsWith('__KEY') && v?.trim()) {
        const id = name.slice(humanPrefix.length, -'__KEY'.length);
        if (/^HUMAN_[A-Z0-9_]+$/.test(id)) humanKeys[id] = v.trim();
      }
    }
    if (apiUrl && hasAnyKey(apiKey, personaKeys, humanKeys, seatKeys, sweepKey))
      m.set(slug, {
        slug,
        apiUrl,
        apiKey,
        persona: null,
        personaKeys,
        humanKeys,
        seatKeys,
        sweepKey,
      });
  }
  return m;
}

function hasAnyKey(
  apiKey: string,
  personaKeys: Record<string, string>,
  humanKeys: Record<string, string>,
  seatKeys: Record<string, string> = {},
  sweepKey = '',
): boolean {
  return (
    !!apiKey ||
    !!sweepKey ||
    Object.keys(personaKeys).length > 0 ||
    Object.keys(humanKeys).length > 0 ||
    Object.keys(seatKeys).length > 0
  );
}

/** Files named `<slug>__<KEY>`; keys API_KEY (the tenant key, optional when a persona or human key exists) and URL.
 * URL precedence: mounted `<slug>__URL`, fleet `PLANKA__<SLUG>__URL`, then the shared template. */
export function loadTenantCredsFromDir(
  dir: string,
  urlTemplate: string | undefined,
  env: NodeJS.ProcessEnv = {},
  fallbackUrls?: ReadonlyMap<string, string>,
): Map<string, TenantCreds> {
  const bySlug = new Map<string, Record<string, string>>();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return new Map();
  }
  for (const f of names) {
    // KEY allows digits: a persona id like ops-1720 maps to OPS_1720_API_KEY (slugEnvKey).
    const m = /^([a-z][a-z0-9-]{1,22})__([A-Z][A-Z0-9_]*)$/.exec(f);
    if (!m) continue;
    let v = '';
    try {
      v = readFileSync(join(dir, f), 'utf8').trim();
    } catch {
      continue;
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const rec = bySlug.get(m[1]!) ?? {};
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    rec[m[2]!] = v;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    bySlug.set(m[1]!, rec);
  }
  const out = new Map<string, TenantCreds>();
  for (const [slug, rec] of bySlug) {
    // Credential volumes hold keys, while the fleet supplies non-secret routing in env.
    // In particular the hub lives in `hub`, not the template's `spoke-hub` namespace.
    const apiUrl = (
      rec.URL ??
      env[`PLANKA__${slugEnvKey(slug)}__URL`] ??
      (urlFromTemplate(urlTemplate, slug) || fallbackUrls?.get(slug) || '')
    )
      .trim()
      .replace(/\/+$/, '');
    const apiKey = rec.API_KEY ?? '';
    const sweepKey = rec.SWEEP_API_KEY ?? '';
    const personaKeys: Record<string, string> = {};
    const humanKeys: Record<string, string> = {};
    const seatKeys: Record<string, string> = {};
    for (const [key, v] of Object.entries(rec)) {
      if (key === SEAT_ADMIN || key === SWEEP_FILE) continue;
      const seat = SEAT_FILE_RE.exec(key);
      if (seat) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (v) seatKeys[seat[1]!] = v;
        continue;
      }
      const human = /^(HUMAN_[A-Z0-9_]+)_API_KEY$/.exec(key);
      if (human && v) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        humanKeys[human[1]!] = v;
        continue;
      }
      const mm = /^([A-Z][A-Z0-9_]*)_API_KEY$/.exec(key);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (mm && key !== 'API_KEY' && v) personaKeys[mm[1]!] = v;
    }
    if (apiUrl && hasAnyKey(apiKey, personaKeys, humanKeys, seatKeys, sweepKey))
      out.set(slug, {
        slug,
        apiUrl,
        apiKey,
        persona: null,
        personaKeys,
        humanKeys,
        seatKeys,
        sweepKey,
      });
  }
  return out;
}

export class TenantResolver {
  private readonly fallbackUrls: Map<string, string>;

  /** `credsDir`: the mounted credential directory; tenant, persona, human, and seat keys are re-read from it on each call. */
  constructor(
    private readonly credsBySlug: Map<string, TenantCreds>,
    private readonly credsDir: string | null = null,
    private readonly urlTemplate?: string,
    private readonly env: NodeJS.ProcessEnv = {},
  ) {
    this.fallbackUrls = new Map(
      [...credsBySlug.entries()]
        .filter(([, c]) => Boolean(c.apiUrl))
        .map(([slug, c]) => [slug, c.apiUrl]),
    );
  }

  private liveCredsMap(): Map<string, TenantCreds> {
    if (!this.credsDir) return this.credsBySlug;
    return loadTenantCredsFromDir(this.credsDir, this.urlTemplate, this.env, this.fallbackUrls);
  }

  private readDirKey(filename: string): string {
    if (!this.credsDir) return '';
    try {
      return readFileSync(join(this.credsDir, filename), 'utf8').trim();
    } catch {
      return '';
    }
  }

  /**
   * Resolve a single tenant's API URL without scanning credsDir.
   * URL precedence matches loadTenantCredsFromDir: mounted `<slug>__URL`, fleet env, template, fallbackUrls.
   */
  private resolveApiUrl(slug: string): string {
    if (!this.credsDir) return this.credsBySlug.get(slug)?.apiUrl ?? '';
    if (!SLUG_RE.test(slug)) return '';
    const mountedUrl = this.readDirKey(`${slug}__URL`);
    return (
      mountedUrl ||
      this.env[`PLANKA__${slugEnvKey(slug)}__URL`] ||
      urlFromTemplate(this.urlTemplate, slug) ||
      this.fallbackUrls.get(slug) ||
      ''
    )
      .trim()
      .replace(/\/+$/, '');
  }

  /**
   * Load only `<slug>__*` files from credsDir so per-tenant status/existence queries never read
   * other tenants' credential files from disk.
   */
  private loadTenantFromDir(slug: string): TenantCreds | null {
    if (!this.credsDir) return this.credsBySlug.get(slug) ?? null;
    if (!SLUG_RE.test(slug)) return null;
    const prefix = `${slug}__`;
    let names: string[] = [];
    try {
      names = readdirSync(this.credsDir);
    } catch {
      return null;
    }
    const rec: Record<string, string> = {};
    for (const f of names) {
      if (!f.startsWith(prefix)) continue;
      const key = f.slice(prefix.length);
      if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
      try {
        rec[key] = readFileSync(join(this.credsDir, f), 'utf8').trim();
      } catch {
        // Ignore transient read errors while mounted secret files rotate.
      }
    }
    const apiUrl = (
      rec.URL ??
      this.env[`PLANKA__${slugEnvKey(slug)}__URL`] ??
      (urlFromTemplate(this.urlTemplate, slug) || this.fallbackUrls.get(slug) || '')
    )
      .trim()
      .replace(/\/+$/, '');
    const apiKey = rec.API_KEY ?? '';
    const sweepKey = rec.SWEEP_API_KEY ?? '';
    const personaKeys: Record<string, string> = {};
    const humanKeys: Record<string, string> = {};
    const seatKeys: Record<string, string> = {};
    for (const [key, v] of Object.entries(rec)) {
      if (key === SEAT_ADMIN || key === SWEEP_FILE) continue;
      const seat = SEAT_FILE_RE.exec(key);
      if (seat) {
        // biome-ignore lint/style/noNonNullAssertion: regex capture group 1 is guaranteed on match
        if (v) seatKeys[seat[1]!] = v;
        continue;
      }
      const human = /^(HUMAN_[A-Z0-9_]+)_API_KEY$/.exec(key);
      if (human && v) {
        // biome-ignore lint/style/noNonNullAssertion: regex capture group 1 is guaranteed on match
        humanKeys[human[1]!] = v;
        continue;
      }
      const mm = /^([A-Z][A-Z0-9_]*)_API_KEY$/.exec(key);
      // biome-ignore lint/style/noNonNullAssertion: regex capture group 1 is guaranteed on match
      if (mm && key !== 'API_KEY' && v) personaKeys[mm[1]!] = v;
    }
    if (!apiUrl || !hasAnyKey(apiKey, personaKeys, humanKeys, seatKeys, sweepKey)) return null;
    return { slug, apiUrl, apiKey, persona: null, personaKeys, humanKeys, seatKeys, sweepKey };
  }

  private tenantKey(slug: string): string {
    if (this.credsDir) {
      if (!SLUG_RE.test(slug)) return '';
      return this.readDirKey(`${slug}__API_KEY`);
    }
    return this.credsBySlug.get(slug)?.apiKey ?? '';
  }

  /**
   * A persona's own key, fresh from the mounted file when `credsDir` is set so projected ExternalSecrets
   * take effect and rotate without a restart or falling back to another persona or tenant key.
   */
  private personaKey(slug: string, persona: string): string {
    const k = slugEnvKey(persona);
    if (
      !k ||
      k === 'SWEEP' ||
      k === 'SEAT_ADMIN' ||
      /^SEAT_/.test(k) ||
      /^HUMAN_/.test(k) ||
      !/^[A-Z][A-Z0-9_]*$/.test(k)
    )
      return '';
    if (this.credsDir) {
      if (!SLUG_RE.test(slug)) return '';
      return this.readDirKey(`${slug}__${k}_API_KEY`);
    }
    return this.credsBySlug.get(slug)?.personaKeys?.[k] ?? '';
  }

  private readSweepKey(slug: string): string {
    if (this.credsDir) {
      if (!SLUG_RE.test(slug)) return '';
      return this.readDirKey(`${slug}__${SWEEP_FILE}`);
    }
    return this.credsBySlug.get(slug)?.sweepKey ?? '';
  }

  /**
   * Ensure the dedicated sweep key never aliases the tenant key, any persona key (such as main),
   * any human admin key, or any specialist seat key for this tenant. Reads only this tenant's keys.
   */
  private assertSweepIsolation(slug: string, sweepKey: string): void {
    const tenant = this.loadTenantFromDir(slug);
    if (!tenant) return;
    if (tenant.apiKey && sweepKey === tenant.apiKey)
      throw new Error(`Planka sweep key for '${slug}' is the tenant key; nothing was sent`);
    for (const [persona, key] of Object.entries(tenant.personaKeys ?? {})) {
      if (key && sweepKey === key)
        throw new Error(
          `Planka sweep key for '${slug}' aliases persona '${persona}' key; nothing was sent`,
        );
    }
    for (const key of Object.values(tenant.humanKeys ?? {})) {
      if (key && sweepKey === key)
        throw new Error(
          `Planka sweep key for '${slug}' aliases a human admin key; nothing was sent`,
        );
    }
    for (const [seat, key] of Object.entries(tenant.seatKeys ?? {})) {
      if (key && sweepKey === key)
        throw new Error(
          `Planka sweep key for '${slug}' aliases seat '${seat}' key; nothing was sent`,
        );
    }
  }

  /**
   * The dedicated non-human sweep identity's own key (`<slug>__SWEEP_API_KEY`). Never falls back to
   * `main`, any other persona, a human admin, or the tenant key, and fails closed if aliased.
   */
  credsForSweep(slug: string): TenantCreds {
    if (!this.credsDir) {
      const c = this.credsBySlug.get(slug);
      if (!c) throw new Error(`Planka not configured for tenant '${slug}'`);
      if (c.slug !== slug)
        throw new Error(`tenant isolation violation: '${slug}' resolved to '${c.slug}'`);
      const sweepKey = this.readSweepKey(slug);
      if (!sweepKey) throw new Error(`Planka sweep key for '${slug}' is not configured`);
      this.assertSweepIsolation(slug, sweepKey);
      return { slug: c.slug, apiUrl: c.apiUrl, apiKey: sweepKey, persona: null, sweep: true };
    }
    const apiUrl = this.resolveApiUrl(slug);
    if (!apiUrl) throw new Error(`Planka not configured for tenant '${slug}'`);
    const sweepKey = this.readSweepKey(slug);
    if (!sweepKey) {
      if (!this.hasCreds(slug)) throw new Error(`Planka not configured for tenant '${slug}'`);
      throw new Error(`Planka sweep key for '${slug}' is not configured`);
    }
    this.assertSweepIsolation(slug, sweepKey);
    return { slug, apiUrl, apiKey: sweepKey, persona: null, sweep: true };
  }

  /** True when `<slug>__SWEEP_API_KEY` (dedicated non-human sweep credential) is configured. */
  hasSweepKey(slug: string): boolean {
    if (!this.credsDir) {
      if (!this.credsBySlug.has(slug)) return false;
      return !!this.readSweepKey(slug);
    }
    if (!this.resolveApiUrl(slug)) return false;
    return !!this.readSweepKey(slug);
  }

  /**
   * A seat's own key, fresh from the mounted file when there is one (ESO refreshes it after a rotation and
   * removes it with the fleet entry), else the key loaded at start. Empty when the seat has none.
   */
  private seatKey(slug: string, persona: string): string {
    const k = slugEnvKey(persona);
    if (!k || k === 'ADMIN') return '';
    if (this.credsDir) {
      if (!SLUG_RE.test(slug)) return '';
      return this.readDirKey(`${slug}__SEAT_${k}_API_KEY`);
    }
    return this.credsBySlug.get(slug)?.seatKeys?.[k] ?? '';
  }

  /**
   * True when `persona` is a runtime specialist seat of this tenant: it has a seat key and no pack persona key.
   * Such a caller is held to the seat tools (server.ts SEAT_TOOLS) whatever the gateway admitted.
   */
  isSeat(slug: string, persona: string | null): boolean {
    if (!persona) return false;
    if (!this.credsDir) {
      const c = this.credsBySlug.get(slug);
      if (!c || this.personaKey(slug, persona)) return false;
      return !!this.seatKey(slug, persona);
    }
    if (!this.resolveApiUrl(slug) || this.personaKey(slug, persona)) return false;
    return !!this.seatKey(slug, persona);
  }

  /**
   * Downstream creds for a RESOLVED slug and, when given, a RESOLVED persona (plan C13): the
   * persona's own key or an error. Never another tenant's, never the tenant key for a persona.
   */
  credsFor(slug: string, persona: string | null = null): TenantCreds {
    if (!this.credsDir) {
      const c = this.credsBySlug.get(slug);
      if (!c) throw new Error(`Planka not configured for tenant '${slug}'`);
      if (c.slug !== slug)
        throw new Error(`tenant isolation violation: '${slug}' resolved to '${c.slug}'`);
      if (!persona) {
        const apiKey = this.tenantKey(slug);
        if (!apiKey)
          throw new Error(
            `Planka tenant key for '${slug}' is not configured (only persona keys are); call as a persona`,
          );
        return { slug: c.slug, apiUrl: c.apiUrl, apiKey, persona: null };
      }
      const key = this.personaKey(slug, persona);
      const seatKey = this.seatKey(slug, persona);
      if (key && seatKey)
        throw new Error(
          `Planka persona '${persona}' of tenant '${slug}' has both a pack key and a seat key; nothing was sent`,
        );
      const apiKey = this.tenantKey(slug);
      if (seatKey) {
        if (apiKey && seatKey === apiKey)
          throw new Error(
            `Planka key for seat '${persona}' of tenant '${slug}' is the tenant key; nothing was modified`,
          );
        return { slug: c.slug, apiUrl: c.apiUrl, apiKey: seatKey, persona, seat: true };
      }
      if (!key)
        throw new Error(`Planka key for persona '${persona}' of tenant '${slug}' not configured`);
      return { slug: c.slug, apiUrl: c.apiUrl, apiKey: key, persona };
    }

    const apiUrl = this.resolveApiUrl(slug);
    if (!apiUrl) throw new Error(`Planka not configured for tenant '${slug}'`);
    if (!persona) {
      const apiKey = this.tenantKey(slug);
      if (apiKey) return { slug, apiUrl, apiKey, persona: null };
      if (!this.hasCreds(slug)) throw new Error(`Planka not configured for tenant '${slug}'`);
      throw new Error(
        `Planka tenant key for '${slug}' is not configured (only persona keys are); call as a persona`,
      );
    }
    const key = this.personaKey(slug, persona);
    const seatKey = this.seatKey(slug, persona);
    if (key && seatKey)
      throw new Error(
        `Planka persona '${persona}' of tenant '${slug}' has both a pack key and a seat key; nothing was sent`,
      );
    if (seatKey) {
      // A seat writes as itself or not at all: never the tenant key, even when its file holds a copy of it.
      const apiKey = this.tenantKey(slug);
      if (apiKey && seatKey === apiKey)
        throw new Error(
          `Planka key for seat '${persona}' of tenant '${slug}' is the tenant key; nothing was modified`,
        );
      return { slug, apiUrl, apiKey: seatKey, persona, seat: true };
    }
    if (key) return { slug, apiUrl, apiKey: key, persona };
    if (!this.hasCreds(slug)) throw new Error(`Planka not configured for tenant '${slug}'`);
    throw new Error(`Planka key for persona '${persona}' of tenant '${slug}' not configured`);
  }

  /**
   * The hub admin's own key. Never the tenant key, even when the file was filled
   * with a copy of it. A missing key throws before any upstream call.
   */
  credsForHuman(slug: string, email: string): TenantCreds {
    if (!this.credsDir) {
      const c = this.credsBySlug.get(slug);
      if (!c) throw new Error(`Planka not configured for tenant '${slug}'`);
      if (c.slug !== slug)
        throw new Error(`tenant isolation violation: '${slug}' resolved to '${c.slug}'`);
      const id = humanPlankaKeyId(email);
      const key = c.humanKeys?.[id] ?? '';
      if (!key)
        throw new Error(
          `Planka key for hub admin '${email}' is not configured; nothing was modified`,
        );
      const apiKey = this.tenantKey(slug);
      if (apiKey && key === apiKey)
        throw new Error(
          `Planka key for hub admin '${email}' is the hub tenant key; nothing was modified`,
        );
      return { slug: c.slug, apiUrl: c.apiUrl, apiKey: key, persona: null };
    }
    const apiUrl = this.resolveApiUrl(slug);
    if (!apiUrl) throw new Error(`Planka not configured for tenant '${slug}'`);
    const id = humanPlankaKeyId(email);
    // Human keys are minted after the process starts. Read the mounted file on
    // each call, the same way seat and persona keys do, so a Ready ExternalSecret
    // does not need a restart to become visible.
    const key = this.readDirKey(`${slug}__${id}_API_KEY`);
    if (!key) {
      if (!this.hasCreds(slug)) throw new Error(`Planka not configured for tenant '${slug}'`);
      throw new Error(
        `Planka key for hub admin '${email}' is not configured; nothing was modified`,
      );
    }
    const apiKey = this.tenantKey(slug);
    if (apiKey && key === apiKey)
      throw new Error(
        `Planka key for hub admin '${email}' is the hub tenant key; nothing was modified`,
      );
    return { slug, apiUrl, apiKey: key, persona: null };
  }

  hasHuman(slug: string, email: string): boolean {
    try {
      const id = humanPlankaKeyId(email);
      if (!this.credsDir) {
        const c = this.credsBySlug.get(slug);
        return !!c?.humanKeys?.[id];
      }
      if (!this.resolveApiUrl(slug)) return false;
      return !!this.readDirKey(`${slug}__${id}_API_KEY`);
    } catch {
      return false;
    }
  }

  hasCreds(slug: string): boolean {
    return this.loadTenantFromDir(slug) !== null;
  }

  /** True when `<slug>__API_KEY` (the no-persona tenant fallback key) is configured for this tenant. */
  hasTenantKey(slug: string): boolean {
    if (!this.credsDir) {
      if (!this.credsBySlug.has(slug)) return false;
      return !!this.tenantKey(slug);
    }
    if (!this.resolveApiUrl(slug)) return false;
    return !!this.tenantKey(slug);
  }

  /** The tenant's Planka API URL, or null when the tenant is not configured. Never a key. */
  apiUrlOf(slug: string): string | null {
    return this.loadTenantFromDir(slug)?.apiUrl ?? null;
  }

  hasPersona(slug: string, persona: string): boolean {
    if (!this.credsDir) {
      if (!this.credsBySlug.has(slug)) return false;
      return !!(this.personaKey(slug, persona) || this.seatKey(slug, persona));
    }
    if (!this.resolveApiUrl(slug)) return false;
    return !!(this.personaKey(slug, persona) || this.seatKey(slug, persona));
  }

  /** Persona env keys with a key for this tenant (names only). */
  personasOf(slug: string): string[] {
    return Object.keys(this.loadTenantFromDir(slug)?.personaKeys ?? {});
  }

  get tenantCount(): number {
    return this.liveCredsMap().size;
  }
}

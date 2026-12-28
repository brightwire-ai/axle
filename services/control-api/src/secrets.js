// `secrets`: allowlisted Secret Manager provision for hub agents (provision plan
// docs/plan/control-api-provision-plan.md 4.2; PRD 9.2, 12.3, 15). Metadata in,
// metadata out: the Control API creates a secret container and, for `generate`,
// one random version; no route ever returns, logs or audits a payload. Creation
// is project-level in IAM and cannot be conditioned (identities module), so the
// name allowlist below is the control on which containers exist at all.
//
//   tenant--<slug>--<KEY>            tenant route only, slug-bound (tenant token or persona scope)
//   int--<server>--<slug>--<KEY>     tenant route (slug) or hub route (slug = hub); server from the fleet
//                                    MCP catalog (hub/values.yaml mcp.servers); persona scope, never a tenant token
//   platform--<group>--<KEY>         hub route only, names listed in the policy (platformNames), generate/placeholder
//   admin--*, platform--control-api--*, platform--hub--*, ...   denied on every path, always, tested
//
// Rotation is not a flag here: adding a version to an existing name is the `secret-rotate` request kind
// (approved, audited, paired with the consumer restart). A POST on an existing name is a 200 no-op.
// `placeholder` creates the container with no version: ESO reports the ExternalSecret as not synced,
// which is the honest state until a human adds the value.

//
// Secret entry (Casey, 2026-10-09; PRD 12.3 as amended): the one route that writes a value a person typed,
// POST /api/secrets/:name/value, for (a) human placeholders (axle-kind=placeholder) and (b) declared integration
// credentials int--<server>--<slug>--<KEY>. Humans only (hub-admin, or a spoke-admin for its own tenant), one-use
// confirmation bound to the person, the action and the name. The value is write-only: it goes from the request body
// to Secret Manager and nowhere else (no response, log line, audit record or error message carries it).

import { createHash, randomBytes } from 'node:crypto';
import { actorOf } from './auth.js';
import { SLUG_RE } from './config.js';
import { mapLimit } from './fleetread.js';
import { HttpError } from './http.js';
import { applyRegistrations, registrationEnabled } from './hub-registration.js';
import { isIntegrationKey } from './integration-keys.js';
import { log } from './log.js';
import { getPath, parseYaml } from './miniyaml.js';
import { SECRET_NAME_RE } from './tokens.js';

export const SECRET_KINDS = Object.freeze(['generate', 'placeholder']);
// base64url: the URL-safe alphabet oauth2-proxy decodes cookie secrets with (site module, WR17).
export const ENCODINGS = Object.freeze(['base64', 'hex', 'base64url']);
export const KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const SERVER_RE = /^[a-z][a-z0-9-]{1,25}$/;
export const GROUP_RE = /^[a-z][a-z0-9-]{1,40}$/;
export const NAME_MAX = 255;
/** Never provisionable through this module, whatever the policy says (plan 4.1 (5)). */
export const BUILTIN_DENY = Object.freeze([
  'admin--',
  'platform--control-api--',
  'platform--hub--',
  'platform--llm-proxy--',
  'platform--governed-gateway--',
  'platform--external-secrets--',
]);
const INPUT_KEYS = Object.freeze(['name', 'kind', 'bytes', 'encoding', 'ticket', 'reason']);
const DEFAULT_RATE_PER_HOUR = 10;
const CATALOG_TTL_MS = 60_000;

/**
 * SECRET_PROVISION_POLICY: empty / `off` -> null (routes 503). Else JSON
 * `{ platformNames?: ["platform--hub-agents--*"], deny?: ["prefix--"], ratePerHour?: 10 }`.
 * platformNames are `platform--<group>--*` prefixes the hub route may provision (random, platform-owned);
 * a platformName inside the built-in deny list is a configuration error, not an override.
 */
export function parseProvisionPolicy(raw) {
  if (raw == null) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text || text === 'off') return null;
    try {
      obj = JSON.parse(text);
    } catch {
      throw new Error('SECRET_PROVISION_POLICY must be a JSON object or off');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('SECRET_PROVISION_POLICY must be a JSON object or off');
  const platformNames = [];
  for (const p of Array.isArray(obj.platformNames) ? obj.platformNames : []) {
    const m = /^(platform--[a-z][a-z0-9-]{1,40}--)\*$/.exec(String(p).trim());
    if (!m)
      throw new Error(
        `SECRET_PROVISION_POLICY.platformNames entry ${JSON.stringify(p)} must look like platform--<group>--*`,
      );
    if (BUILTIN_DENY.some((d) => m[1].startsWith(d)))
      throw new Error(
        `SECRET_PROVISION_POLICY.platformNames may not list a denied prefix (${m[1]})`,
      );
    if (!platformNames.includes(m[1])) platformNames.push(m[1]);
  }
  const deny = [...BUILTIN_DENY];
  for (const d of Array.isArray(obj.deny) ? obj.deny : []) {
    const s = String(d).trim();
    if (!/^[a-z][a-z0-9-]*--[a-z0-9-]*-*$/.test(s) && !/^[a-z][a-z0-9-]*--$/.test(s))
      throw new Error(
        `SECRET_PROVISION_POLICY.deny entry ${JSON.stringify(d)} must be a name prefix ending in --`,
      );
    if (!deny.includes(s)) deny.push(s);
  }
  const ratePerHour = Math.min(Math.max(Number(obj.ratePerHour) || DEFAULT_RATE_PER_HOUR, 1), 1000);
  return { platformNames, deny, ratePerHour };
}

/** Split a Secret Manager name into its family; `other` for anything outside the three shapes. */
export function classifySecretName(name) {
  const s = String(name || '');
  if (!s || s.length > NAME_MAX) return { family: 'other' };
  let m = /^tenant--([a-z][a-z0-9-]{1,30}[a-z0-9])--([A-Z][A-Z0-9_]{1,63})$/.exec(s);
  if (m) return { family: 'tenant', slug: m[1], key: m[2] };
  m = /^int--([a-z][a-z0-9-]{1,25})--([a-z][a-z0-9-]{1,30}[a-z0-9])--([A-Z][A-Z0-9_]{1,63})$/.exec(
    s,
  );
  if (m) return { family: 'int', server: m[1], slug: m[2], key: m[3] };
  m = /^platform--([a-z][a-z0-9-]{1,40})--([A-Z][A-Z0-9_]{1,63})$/.exec(s);
  if (m) return { family: 'platform', group: m[1], key: m[2], prefix: `platform--${m[1]}--` };
  return { family: 'other' };
}

/** Validate a provision body. Unknown fields are rejected: there is no `rotate`, `value` or `fromRef` here. */
export function validateProvisionInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'body must be an object');
  const unknown = Object.keys(body).filter((k) => !INPUT_KEYS.includes(k));
  if (unknown.length) {
    const hint = unknown.some((k) => ['rotate', 'value', 'payload', 'data', 'fromRef'].includes(k))
      ? '; rotation is the secret-rotate request kind and values never pass through this API'
      : '';
    throw new HttpError(400, `unknown field(s): ${unknown.join(', ')}${hint}`);
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) throw new HttpError(400, 'name is required');
  if (name.length > NAME_MAX) throw new HttpError(400, `name longer than ${NAME_MAX}`);
  const kind = body.kind === undefined ? 'generate' : String(body.kind);
  if (!SECRET_KINDS.includes(kind))
    throw new HttpError(400, `kind must be one of ${SECRET_KINDS.join(', ')}`);
  const bytes = body.bytes === undefined ? 32 : Number(body.bytes);
  if (!Number.isInteger(bytes) || bytes < 16 || bytes > 64)
    throw new HttpError(400, 'bytes must be an integer between 16 and 64');
  const encoding = body.encoding === undefined ? 'base64' : String(body.encoding);
  if (!ENCODINGS.includes(encoding))
    throw new HttpError(400, `encoding must be one of ${ENCODINGS.join(', ')}`);
  const ticket =
    body.ticket === undefined || body.ticket === null ? '' : String(body.ticket).slice(0, 120);
  const reason =
    body.reason === undefined || body.reason === null ? '' : String(body.reason).slice(0, 500);
  return { name, kind, bytes, encoding, ticket, reason };
}

// ---- metadata inventory (hub Pulse Secrets page, card PULSE-SECRETS) ----
// Names and metadata only, never values. This module has no payload read of any kind (test/secrets.test.js greps
// it for one and fails), and every inventory row is built
// field by field from the allowlist below, so a new field on the Secret Manager resource never reaches a caller.

const MIGRATION_LABEL_KEYS_LIST = ['migrated-from', 'migration'];

/** The only keys an inventory row carries (response schema allowlist). */
export const SECRET_METADATA_FIELDS = Object.freeze([
  'name',
  'scope',
  'family',
  'tenant',
  'group',
  'integration',
  'labels',
  'createdAt',
  'versionCount',
  'enabledVersionCount',
  'latestVersion',
  'lastRotatedAt',
  'rotation',
  'replication',
  'protected',
  // PULSE-SECRETS.1: the expected-but-empty flag and the ExternalSecrets that read the name (null = could not be read).
  'noEnabledVersion',
  'referencedBy',
  'referenceCount',
]);
/** Label keys an inventory row may show (the axle-* labels this repo writes); any other label is dropped. */
export const INVENTORY_LABEL_KEYS = Object.freeze([
  'axle-managed-by',
  'axle-kind',
  'axle-bytes',
  'axle-encoding',
  'axle-prefix',
  'axle-integration',
  'axle-tenant',
  'axle-component',
  'axle-persona',
  'axle-purpose',
  // Secret entry: who typed the first value of a human-entered integration credential (label-safe e-mail).
  'axle-entered-by',
  // Migration bookkeeping (PULSE-SECRETS.1): which legacy source a name was copied from, and the migration batch.
  // Shown as-is; Secret Manager already limits label values to 63 lower-case characters, and LABEL_VALUE_RE holds that.
  ...MIGRATION_LABEL_KEYS_LIST,
]);
/** Labels the `migration=` filter matches (either one equal to the value). */
export const MIGRATION_LABEL_KEYS = Object.freeze([...MIGRATION_LABEL_KEYS_LIST]);
/** `migration`: one label value (lower-case letters, digits, `-`, `_`; 1-63 characters). */
export const INVENTORY_MIGRATION_RE = /^[a-z0-9_-]{1,63}$/;
const LABEL_VALUE_RE = /^[a-z0-9_-]{0,63}$/;
const VERSION_STATES = Object.freeze(['ENABLED', 'DISABLED', 'DESTROYED']);
/** `prefix`: a family (`platform--`, `tenant--`, `int--`) optionally narrowed by one segment (`tenant--acme--`). */
export const INVENTORY_PREFIX_RE = /^(?:platform|tenant|int)--(?:[a-z][a-z0-9-]{0,40}--)?$/;
/** `q`: plain name text (letters, digits, `-`, `_`), at most 80 characters. */
export const INVENTORY_Q_RE = /^[A-Za-z0-9_-]{1,80}$/;
export const INVENTORY_MAX = 500;
const INVENTORY_FAN_OUT = 8;
/** At most this many referencing ExternalSecrets per row (referenceCount keeps the full number). */
export const REFERENCES_MAX = 20;
/** At most this many "expected but missing" items per answer (missingTruncated says when more matched). */
export const MISSING_MAX = 200;
/**
 * Request payload fields that hold a secret name, by kind. Only these are read. `integration` requests name an MCP
 * server, a persona and tools, never a secret (the tool-grant apply checks an int--<server>--<slug>-- prefix exists),
 * so they add no expected name.
 */
export const REQUEST_SECRET_FIELDS = Object.freeze({ 'secret-rotate': Object.freeze(['name']) });
/** Request states that still expect their secret: anything not applied, rejected or cancelled. */
export const OPEN_REQUEST_STATES = Object.freeze(['open', 'approved', 'needs-human']);
const REQUEST_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const K8S_OBJECT_NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
// SECRET_NAME_RE (tokens.js) covers platform-- and tenant--; integration names add the server segment.
const INT_SECRET_NAME_RE = /^int--[a-z][a-z0-9-]{1,25}--[a-z0-9-]+--[A-Z0-9_]+$/;
const ES_FAN_OUT = 8;
const ES_LIST_LIMIT = 500;

/**
 * Scope of a name for the inventory, by prefix (lenient on the key so older Terraform names still show):
 * platform--<group>--*, tenant--<slug>--*, int--<server>--<slug>--*. Anything else (admin--*, unprefixed) -> null
 * and is never listed: the Control API holds no metadata rights there.
 */
export function inventoryScopeOf(name) {
  const s = String(name || '');
  if (!s || s.length > NAME_MAX) return null;
  let m = /^platform--([a-z][a-z0-9-]*?)--[A-Za-z0-9_-]/.exec(s);
  if (m)
    return { scope: 'platform', family: 'platform', tenant: null, group: m[1], integration: null };
  m = /^tenant--([a-z][a-z0-9-]{1,30}[a-z0-9])--[A-Za-z0-9_-]/.exec(s);
  if (m) return { scope: 'tenant', family: 'tenant', tenant: m[1], group: null, integration: null };
  m = /^int--([a-z][a-z0-9-]{1,25})--([a-z][a-z0-9-]{1,30}[a-z0-9])--[A-Za-z0-9_-]/.exec(s);
  if (m) return { scope: 'tenant', family: 'int', tenant: m[2], group: null, integration: m[1] };
  return null;
}

/** `GET /api/secrets?view=metadata` query -> { prefix, tenant, q, migration } ('' when absent); 400 on anything else. */
export function parseInventoryQuery(query) {
  const get = (k) => (query?.get(k) ?? '').trim();
  const prefix = get('prefix');
  const tenant = get('tenant');
  const q = get('q');
  const migration = get('migration');
  if (migration && !INVENTORY_MIGRATION_RE.test(migration))
    throw new HttpError(
      400,
      'migration must be one label value: lower-case letters, digits, - or _ (at most 63 characters)',
    );
  if (prefix && !INVENTORY_PREFIX_RE.test(prefix))
    throw new HttpError(
      400,
      'prefix must be platform--, tenant-- or int--, optionally with one more segment ending in -- (e.g. tenant--acme--)',
    );
  if (tenant && !SLUG_RE.test(tenant)) throw new HttpError(400, 'tenant must be a tenant slug');
  if (q && !INVENTORY_Q_RE.test(q))
    throw new HttpError(400, 'q must be letters, digits, - or _ (at most 80 characters)');
  return { prefix, tenant, q, migration };
}

/**
 * A secret name some consumer expects, or null: the SECRET_NAME_RE shapes (platform--, tenant--) plus int--, at most
 * NAME_MAX, and a name the inventory covers (never admin-- or unprefixed). Anything else is ignored, not reported.
 */
export function expectedSecretName(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > NAME_MAX) return null;
  if (!SECRET_NAME_RE.test(s) && !INT_SECRET_NAME_RE.test(s)) return null;
  return inventoryScopeOf(s) ? s : null;
}

/** Open requests -> [{ name, source: 'request', ref: <request id> }] from the REQUEST_SECRET_FIELDS fields only. */
export function requestSecretRefs(rows) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const fields =
      r && Object.hasOwn(REQUEST_SECRET_FIELDS, r.kind) ? REQUEST_SECRET_FIELDS[r.kind] : null;
    if (
      !fields ||
      !OPEN_REQUEST_STATES.includes(r.status) ||
      !REQUEST_ID_RE.test(String(r.id || ''))
    )
      continue;
    const payload = r.payload && typeof r.payload === 'object' ? r.payload : {};
    for (const f of fields) {
      const name = expectedSecretName(payload[f]);
      if (name) out.push({ name, source: 'request', ref: String(r.id) });
    }
  }
  return out;
}

/**
 * ExternalSecrets of one namespace -> [{ key, namespace, name }]: `spec.data[].remoteRef.key` and
 * `spec.dataFrom[].extract.key` only (names, never values; `find` selectors name no single secret). Nothing else of
 * the object is read: no annotations, status messages or target templates.
 */
export function externalSecretRefsOf(namespace, items) {
  const out = [];
  for (const o of Array.isArray(items) ? items : []) {
    const name = String(o?.metadata?.name || '');
    if (!K8S_OBJECT_NAME_RE.test(name)) continue;
    const spec = o.spec && typeof o.spec === 'object' ? o.spec : {};
    const keys = [
      ...(Array.isArray(spec.data) ? spec.data.map((d) => d?.remoteRef?.key) : []),
      ...(Array.isArray(spec.dataFrom) ? spec.dataFrom.map((d) => d?.extract?.key) : []),
    ];
    const seen = new Set();
    for (const k of keys) {
      const key = expectedSecretName(k);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, namespace, name });
    }
  }
  return out;
}

function allowedLabels(labels) {
  const out = {};
  for (const k of INVENTORY_LABEL_KEYS) {
    const v = labels?.[k];
    if (typeof v === 'string' && LABEL_VALUE_RE.test(v)) out[k] = v;
  }
  return out;
}

const isoOrNull = (v) =>
  typeof v === 'string' && Number.isFinite(Date.parse(v))
    ? new Date(Date.parse(v)).toISOString()
    : null;

/** One inventory row from a secret's metadata and its version metadata, allowlisted field by field. */
export function inventoryRow(
  secret,
  scope,
  versions,
  { protectedName = false, references = null } = {},
) {
  const list = Array.isArray(versions) ? versions : null;
  const live = list ? list.filter((v) => v && v.state !== 'DESTROYED') : null;
  const latest =
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    list && list.length
      ? list.reduce((a, b) => (String(b.createTime || '') > String(a.createTime || '') ? b : a))
      : null;
  const rep = secret.replication;
  const rot = secret.rotation;
  return {
    name: String(secret.name),
    scope: scope.scope,
    family: scope.family,
    tenant: scope.tenant,
    group: scope.group,
    integration: scope.integration,
    labels: allowedLabels(secret.labels),
    createdAt: isoOrNull(secret.createTime),
    versionCount: live ? live.length : null,
    enabledVersionCount: list ? list.filter((v) => v && v.state === 'ENABLED').length : null,
    latestVersion: latest
      ? {
          id: /^\d{1,12}$/.test(String(latest.id)) ? String(latest.id) : null,
          state: VERSION_STATES.includes(latest.state) ? latest.state : null,
          createdAt: isoOrNull(latest.createTime),
        }
      : null,
    // A version added after the first one is a rotation (secret-rotate adds versions; provision adds the first).
    lastRotatedAt: list && list.length > 1 && latest ? isoOrNull(latest.createTime) : null,
    rotation:
      rot && typeof rot === 'object'
        ? {
            nextRotationTime: isoOrNull(rot.nextRotationTime),
            rotationPeriod:
              typeof rot.rotationPeriod === 'string' &&
              /^\d{1,12}(?:\.\d+)?s$/.test(rot.rotationPeriod)
                ? rot.rotationPeriod
                : null,
          }
        : null,
    replication:
      rep && typeof rep === 'object'
        ? {
            mode: rep.mode === 'automatic' || rep.mode === 'user-managed' ? rep.mode : 'unknown',
            locations: (Array.isArray(rep.locations) ? rep.locations : [])
              .map(String)
              .filter((l) => /^[a-z0-9-]{1,40}$/.test(l))
              .slice(0, 20),
          }
        : null,
    protected: Boolean(protectedName),
    noEnabledVersion: list ? !list.some((v) => v && v.state === 'ENABLED') : null,
    referencedBy: Array.isArray(references)
      ? references
          .slice(0, REFERENCES_MAX)
          .map((r) => ({ kind: 'ExternalSecret', namespace: r.namespace, name: r.name }))
      : null,
    referenceCount: Array.isArray(references) ? references.length : null,
  };
}

// ---- secret entry: a value a person typed (POST /api/secrets/:name/value) ----

/** Confirmation action for a value write (confirmations.js row `action`). */
export const VALUE_ACTION = 'secret.value.set';
/** Largest value accepted, in UTF-8 bytes (a PEM key or a service-account JSON fits; Secret Manager allows 64 KiB). */
export const VALUE_MAX_BYTES = 16 * 1024;
const VALUE_INPUT_KEYS = Object.freeze(['value', 'confirmationId', 'note']);
const CONFIRMATION_ID_RE = /^cnf_[0-9a-f]{32}$/;
const NOTE_MAX = 300;
/** Writes per person per hour (denied attempts count too, so a refused loop cannot flood the audit stream). */
export const VALUE_RATE_PER_HOUR = 60;

/** Confirmation resource for a name. */
export const valueResource = (name) => `secret:${name}`;

/**
 * What a value confirmation is bound to besides the person: the action and the exact name. Never the value (the
 * person types it after the preview, and a hash of a short value would be guessable).
 */
export function valuePayloadHash(name) {
  return createHash('sha256')
    .update(JSON.stringify({ action: VALUE_ACTION, name: String(name) }))
    .digest('hex');
}

/** Coarse size class for the audit record (never the length itself). */
export function valueSizeBucket(bytes) {
  if (bytes <= 64) return 'up-to-64B';
  if (bytes <= 1024) return 'up-to-1KiB';
  return 'up-to-16KiB';
}

/** Secret Manager label value from an e-mail or actor id: lower-case, [a-z0-9_-], at most 63 characters. */
export function labelSafe(s) {
  return (
    String(s || '')
      .toLowerCase()
      .replace(/@/g, '-at-')
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 63) || 'unknown'
  );
}

/**
 * Validate a value-write body. Errors never quote the value. Unknown fields are refused so a value cannot ride in
 * under another key; `note` is optional plain text kept on the audit record (dropped if it contains the value).
 */
export function validateValueInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'body must be an object');
  const unknown = Object.keys(body).filter((k) => !VALUE_INPUT_KEYS.includes(k));
  if (unknown.length)
    throw new HttpError(
      400,
      `unknown field(s): ${unknown.map((k) => String(k).slice(0, 40)).join(', ')}; send value, confirmationId and an optional note`,
    );
  if (typeof body.value !== 'string') throw new HttpError(400, 'value must be a string');
  const value = body.value;
  if (!value.trim()) throw new HttpError(400, 'value is empty');
  if (Buffer.byteLength(value, 'utf8') > VALUE_MAX_BYTES)
    throw new HttpError(413, `value is larger than ${VALUE_MAX_BYTES / 1024} KiB`);
  const confirmationId = typeof body.confirmationId === 'string' ? body.confirmationId : '';
  if (confirmationId && !CONFIRMATION_ID_RE.test(confirmationId))
    throw new HttpError(400, 'confirmationId is malformed');
  let note =
    typeof body.note === 'string'
      ? body.note
          // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
          .replace(/[\u0000-\u001f\u007f]+/g, ' ')
          .trim()
          .slice(0, NOTE_MAX)
      : '';
  // A note that holds the value (a paste into the wrong field) is dropped, never recorded.
  if (note && (note.includes(value) || value.includes(note))) note = '';
  return { value, confirmationId, note };
}

/** HTTP status from a GCP client error (`... -> 403`) for logs; never the message, which names the request. */
function statusOf(err) {
  if (Number.isInteger(err?.status)) return err.status;
  const m = / -> (\d{3})$/.exec(String(err?.message || ''));
  return m ? Number(m[1]) : null;
}

/** Parsed hub values `mcp.servers` -> Map(server -> [admitted tenant slugs]). */
export function readMcpCatalogFromDoc(doc) {
  const servers = doc?.mcp?.servers;
  const out = new Map();
  if (!servers || typeof servers !== 'object') return out;
  for (const [name, def] of Object.entries(servers)) {
    if (!SERVER_RE.test(name) || !def || typeof def !== 'object') continue;
    const tenants = Array.isArray(def.tenants)
      ? def.tenants.map(String).filter((s) => SLUG_RE.test(s))
      : [];
    out.set(name, tenants);
  }
  return out;
}

/** hub/values.yaml `mcp.servers` -> Map(server -> [admitted tenant slugs]). */
export function readMcpCatalog(text) {
  return readMcpCatalogFromDoc({ mcp: { servers: getPath(parseYaml(text), 'mcp.servers') } });
}

export class Secrets {
  constructor({
    gcp = null,
    audit,
    tenants = null,
    github = null,
    fleet = {},
    policy = null,
    hubSlug = 'hub',
    now = Date.now,
  }) {
    this.gcp = gcp;
    this.audit = audit;
    this.tenants = tenants;
    this.github = github;
    this.fleet = { repo: '', base: 'main', catalogPath: 'hub/values.yaml', ...fleet };
    this.policy = policy;
    this.hubSlug = hubSlug;
    this.now = now;
    this.catalogCache = null;
    this.calls = new Map(); // actor -> [ts]
    // Expected-name sources for the inventory (PULSE-SECRETS.1), wired after construction in server.js:
    // `requests` (Requests: list), `kube` (KubeClient: listExternalSecrets), `namespaceSource` (async () =>
    // [{ namespace }], the diagnostics allowlist). Null -> that source is reported under `unavailable`.
    this.requests = null;
    this.kube = null;
    this.namespaceSource = null;
  }

  /** Secret names open requests expect: { refs } or { refs: [], unavailable }. Payload fields per REQUEST_SECRET_FIELDS. */
  async expectedFromRequests() {
    if (!this.requests || typeof this.requests.list !== 'function')
      return { refs: [], unavailable: 'the request store is not connected' };
    try {
      const rows = [];
      for (const kind of Object.keys(REQUEST_SECRET_FIELDS)) {
        for (const status of OPEN_REQUEST_STATES)
          rows.push(...(await this.requests.list({ kind, status, limit: 500 })));
      }
      return { refs: requestSecretRefs(rows) };
    } catch (err) {
      log.warn('secret inventory: open requests unreadable', { error: err.message });
      return { refs: [], unavailable: 'open requests could not be read' };
    }
  }

  /**
   * remoteRef keys of ExternalSecrets in the readable namespaces (tenant + platform allowlist): { refs } or
   * { refs: null, unavailable } when nothing could be read, { refs, unavailable } when some namespaces failed.
   * Needs `list` on externalsecrets.external-secrets.io in the Control API's cluster role; the reason says when that
   * is missing, never the API path or the upstream message.
   */
  async externalSecretRefs() {
    if (!this.kube || typeof this.kube.listExternalSecrets !== 'function')
      return {
        refs: null,
        unavailable: 'ExternalSecrets are not read: the Control API has no Kubernetes client',
      };
    if (typeof this.namespaceSource !== 'function')
      return {
        refs: null,
        unavailable:
          'ExternalSecrets are not read: no namespace allowlist (the diagnostics lane is off)',
      };
    let namespaces;
    try {
      namespaces = [
        ...new Set(
          (await this.namespaceSource())
            .map((n) => n?.namespace)
            .filter((n) => typeof n === 'string' && n),
        ),
      ];
    } catch (err) {
      log.warn('secret inventory: namespace list failed', { error: err.message });
      return { refs: null, unavailable: 'ExternalSecrets are not read: the namespace list failed' };
    }
    const failures = [];
    const lists = await mapLimit(namespaces, ES_FAN_OUT, async (ns) => {
      try {
        const res = await this.kube.listExternalSecrets(ns, ES_LIST_LIMIT);
        return externalSecretRefsOf(ns, res?.items);
      } catch (err) {
        failures.push(err?.status || 0);
        return [];
      }
    });
    if (failures.length)
      log.warn('secret inventory: ExternalSecret list failed', {
        failed: failures.length,
        of: namespaces.length,
        statuses: [...new Set(failures)],
      });
    if (namespaces.length && failures.length === namespaces.length) {
      return {
        refs: null,
        unavailable: failures.includes(403)
          ? "ExternalSecrets are not read: the Control API's cluster role does not allow listing ExternalSecrets (externalsecrets.external-secrets.io)"
          : 'ExternalSecrets could not be read',
      };
    }
    const refs = lists.flat();
    return failures.length
      ? {
          refs,
          unavailable: `ExternalSecrets could not be read in ${failures.length} of ${namespaces.length} namespaces; references and missing names may be incomplete`,
        }
      : { refs };
  }

  /** Routes answer 503 unless a policy is configured and Secret Manager is reachable. */
  get enabled() {
    return Boolean(this.policy && this.gcp);
  }

  get catalogEnabled() {
    return Boolean(this.github && this.fleet.repo);
  }

  /** The MCP server catalog from the fleet repo on `main`, cached 60 s; null when the GitHub App is absent. */
  async catalog() {
    if (this.catalogCache && this.catalogCache.exp > this.now()) return this.catalogCache.map;
    if (!this.catalogEnabled) return null;
    const file = await this.github.getFile(
      this.fleet.repo,
      this.fleet.catalogPath,
      this.fleet.base,
    );
    let map = new Map();
    if (file?.text) {
      const doc = parseYaml(file.text);
      let merged = doc;
      if (registrationEnabled(doc)) {
        if (typeof this.github.listDirectory !== 'function') {
          throw new HttpError(
            503,
            'spoke registration is on but the fleet directory cannot be listed',
          );
        }
        const listing = await this.github.listDirectory(this.fleet.repo, 'spokes', this.fleet.base);
        const docs = [];
        for (const entry of listing || []) {
          if (entry.type !== 'dir' || !SLUG_RE.test(entry.name)) continue;
          const reg = await this.github.getFile(
            this.fleet.repo,
            `spokes/${entry.name}/hub-registration.yaml`,
            this.fleet.base,
          );
          if (reg?.text) docs.push(parseYaml(reg.text));
        }
        merged = applyRegistrations(doc, docs);
      }
      map = readMcpCatalogFromDoc(merged);
    }
    this.catalogCache = { map, exp: this.now() + CATALOG_TTL_MS };
    return map;
  }

  auditSlugFor(cls) {
    if (cls.family === 'tenant') return cls.slug;
    if (cls.family === 'int' && cls.slug !== this.hubSlug) return cls.slug;
    return this.hubSlug;
  }

  async deny(name, principal, slug, reason, status = 403) {
    await this.audit.append({
      slug: slug || this.hubSlug,
      event: 'secret.provision_denied',
      actor: actorOf(principal),
      subject: name,
      data: { name, reason, status },
    });
    throw new HttpError(status, reason);
  }

  /**
   * Decide from the name alone (never from reason/ticket text). `routeSlug` is the tenant route's
   * slug, or null on the hub route. Returns the classification; throws 403 with a denied audit event.
   */
  async authorize(name, { routeSlug = null, principal }) {
    const cls = classifySecretName(name);
    const auditSlug = cls.family === 'other' ? routeSlug : this.auditSlugFor(cls);
    if (cls.family === 'other')
      return this.deny(
        name,
        principal,
        auditSlug,
        'name is outside tenant--<slug>--KEY, int--<server>--<slug>--KEY and platform--<group>--KEY',
      );
    if (this.policy.deny.some((d) => name.startsWith(d)))
      return this.deny(
        name,
        principal,
        auditSlug,
        'name is on the deny list (control-plane or provider secret)',
      );
    // The hub is a tenant row too; its int-- names are hub-scoped and take the hub route (hub token or admin persona),
    // never the tenant route with a plain provision scope (review of #256, finding 2).
    if (routeSlug !== null && routeSlug === this.hubSlug && cls.family !== 'tenant')
      return this.deny(
        name,
        principal,
        auditSlug,
        'hub-scoped names are provisioned on the hub route (POST /api/secrets)',
      );
    if (cls.family === 'tenant') {
      if (routeSlug === null)
        return this.deny(
          name,
          principal,
          auditSlug,
          'tenant-- names are provisioned on the tenant route',
        );
      if (cls.slug !== routeSlug)
        return this.deny(name, principal, auditSlug, 'name belongs to another tenant');
      return cls;
    }
    if (principal.kind === 'tenant')
      return this.deny(
        name,
        principal,
        auditSlug,
        'tenant tokens may provision tenant-- names only',
      );
    if (cls.family === 'int') {
      const expectedSlug = routeSlug === null ? this.hubSlug : routeSlug;
      if (cls.slug !== expectedSlug)
        return this.deny(
          name,
          principal,
          auditSlug,
          routeSlug === null
            ? 'hub route provisions int--<server>--hub--KEY only'
            : 'name belongs to another tenant',
        );
      if (routeSlug !== null && this.tenants && !(await this.tenants.get(routeSlug)))
        return this.deny(name, principal, auditSlug, 'unknown tenant', 404);
      const catalog = await this.catalog();
      if (!catalog)
        throw new HttpError(
          503,
          'MCP catalog unavailable (GitHub App / FLEET_REPO not configured)',
        );
      if (!catalog.has(cls.server))
        return this.deny(
          name,
          principal,
          auditSlug,
          `integration server ${cls.server} is not in the fleet MCP catalog`,
        );
      return cls;
    }
    // platform
    if (routeSlug !== null)
      return this.deny(
        name,
        principal,
        auditSlug,
        'platform-- names are provisioned on the hub route',
      );
    if (!this.policy.platformNames.includes(cls.prefix))
      return this.deny(
        name,
        principal,
        auditSlug,
        `platform prefix ${cls.prefix} is not in the provision policy`,
      );
    return cls;
  }

  /** Rate-limit key: the token identity, never the caller-supplied persona header a tenant token may carry. */
  static rateKey(principal) {
    if (principal.kind === 'tenant') return `tenant:${principal.slug}`;
    if (principal.kind === 'hub-agent') return `hub-agent:${principal.persona || 'unknown'}`;
    return principal.kind;
  }

  rateCheck(principal) {
    const actor = Secrets.rateKey(principal);
    const now = this.now();
    const recent = (this.calls.get(actor) || []).filter((t) => now - t < 3600_000);
    if (recent.length >= this.policy.ratePerHour) return false;
    recent.push(now);
    this.calls.set(actor, recent);
    return true;
  }

  /** POST: create the container (and one random version for `generate`). Existing name -> 200 no-op. */
  async provision(routeSlug, body, principal) {
    if (!this.enabled) throw new HttpError(503, 'secret provision is not configured');
    const input = validateProvisionInput(body);
    // Every call, denied or not, spends the actor's budget, so a token cannot generate audit writes at request rate.
    if (!this.rateCheck(principal))
      return this.deny(
        input.name,
        principal,
        routeSlug || this.hubSlug,
        'provision rate limit reached for this actor',
        429,
      );
    const cls = await this.authorize(input.name, { routeSlug, principal });
    const auditSlug = this.auditSlugFor(cls);

    let meta;
    try {
      meta = await this.gcp.getSecret(input.name);
    } catch (err) {
      throw new HttpError(502, `secret manager: ${err.message}`);
    }
    if (meta) {
      const versionCount = await this.countVersions(input.name);
      await this.audit.append({
        slug: auditSlug,
        event: 'secret.provision_noop',
        actor: actorOf(principal),
        subject: input.name,
        data: {
          name: input.name,
          kind: input.kind,
          family: cls.family,
          server: cls.server || null,
          versionCount,
          ticket: input.ticket,
          reason: input.reason.slice(0, 200),
        },
      });
      return {
        name: input.name,
        kind: input.kind,
        family: cls.family,
        created: false,
        alreadyExists: true,
        versionCount,
        createdAt: meta.createTime || null,
      };
    }
    // Labels record what was minted so `secret-rotate` can refuse a human-filled placeholder and reuse the
    // original size and alphabet (review of #260, findings 2 and 6).
    const labels = {
      'axle-managed-by': 'control-api',
      'axle-kind': input.kind,
      'axle-bytes': String(input.bytes),
      'axle-encoding': input.encoding,
      'axle-prefix': cls.family,
      ...(cls.family === 'int' ? { 'axle-integration': cls.server } : {}),
      ...(cls.family !== 'platform' ? { 'axle-tenant': cls.slug } : {}),
    };
    let versionCount = 0;
    let created;
    try {
      created = await this.gcp.createSecret(input.name, labels);
    } catch (err) {
      log.error('secret provision failed', {
        name: input.name,
        stage: 'create',
        error: err.message,
      });
      throw new HttpError(502, `secret manager: ${err.message}`);
    }
    if (!created) {
      // Lost a race with another create (or a human): this call adds nothing. A POST never becomes a rotation.
      const existingCount = await this.countVersions(input.name);
      await this.audit.append({
        slug: auditSlug,
        event: 'secret.provision_noop',
        actor: actorOf(principal),
        subject: input.name,
        data: {
          name: input.name,
          kind: input.kind,
          family: cls.family,
          server: cls.server || null,
          versionCount: existingCount,
          ticket: input.ticket,
          reason: input.reason.slice(0, 200),
          race: true,
        },
      });
      return {
        name: input.name,
        kind: input.kind,
        family: cls.family,
        created: false,
        alreadyExists: true,
        versionCount: existingCount,
        createdAt: null,
      };
    }
    if (input.kind === 'generate') {
      try {
        await this.gcp.addSecretVersion(
          input.name,
          randomBytes(input.bytes).toString(input.encoding),
        );
        versionCount = 1;
      } catch (err) {
        // The container exists with no version; say so on the audit stream (a later secret-rotate can fill it).
        log.error('secret provision failed', {
          name: input.name,
          stage: 'addVersion',
          error: err.message,
        });
        await this.audit.append({
          slug: auditSlug,
          event: 'secret.provision_failed',
          actor: actorOf(principal),
          subject: input.name,
          data: {
            name: input.name,
            kind: input.kind,
            family: cls.family,
            stage: 'addVersion',
            versionCount: 0,
            ticket: input.ticket,
          },
        });
        throw new HttpError(502, `secret manager: ${err.message}`);
      }
    }
    await this.audit.append({
      slug: auditSlug,
      event: 'secret.provisioned',
      actor: actorOf(principal),
      subject: input.name,
      data: {
        name: input.name,
        kind: input.kind,
        family: cls.family,
        server: cls.server || null,
        bytes: input.kind === 'generate' ? input.bytes : 0,
        versionCount,
        ticket: input.ticket,
        reason: input.reason.slice(0, 200),
      },
    });
    return {
      name: input.name,
      kind: input.kind,
      family: cls.family,
      created: true,
      alreadyExists: false,
      versionCount,
      createdAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Rotation (the `secret-rotate` request kind, plan 4.2): one new random version on a name this API
   * generated (label axle-managed-by=control-api), inside the same name rules as provision. Never through a
   * bare POST; the request carries the approval and pairs the restart.
   */
  async rotate(name, { slug = null, actor = 'control-api', requestId = null } = {}) {
    if (!this.enabled) throw new HttpError(503, 'secret provision is not configured');
    const cls = classifySecretName(name);
    if (cls.family === 'other')
      throw new HttpError(403, 'name is outside tenant--, int-- and platform-- shapes');
    if (this.policy.deny.some((d) => name.startsWith(d)))
      throw new HttpError(403, 'name is on the deny list (control-plane or provider secret)');
    if (cls.family === 'platform') {
      if (slug !== null && slug !== this.hubSlug)
        throw new HttpError(403, 'platform-- names rotate on the hub tenant');
      if (!this.policy.platformNames.includes(cls.prefix))
        throw new HttpError(403, `platform prefix ${cls.prefix} is not in the provision policy`);
    } else if (slug !== null && cls.slug !== slug) {
      throw new HttpError(403, 'name belongs to another tenant');
    }
    let meta;
    try {
      meta = await this.gcp.getSecret(name);
    } catch (err) {
      throw new HttpError(502, `secret manager: ${err.message}`);
    }
    if (!meta) throw new HttpError(404, 'secret does not exist; provision it first');
    const labels = meta.labels || {};
    if (labels['axle-managed-by'] !== 'control-api')
      throw new HttpError(
        409,
        'rotation is limited to secrets this API generated (label axle-managed-by=control-api)',
      );
    // A placeholder was filled by a human; its value is not ours to replace (review of #260, finding 2).
    if (labels['axle-kind'] !== 'generate')
      throw new HttpError(
        409,
        `rotation is limited to generated secrets (label axle-kind=generate); ${name} is ${labels['axle-kind'] || 'unlabelled'}`,
      );
    // Same size and alphabet as the original, so consumers sized to it keep working (finding 6).
    const bytes = Math.min(Math.max(Number(labels['axle-bytes']) || 32, 16), 64);
    const encoding = ENCODINGS.includes(labels['axle-encoding'])
      ? labels['axle-encoding']
      : 'base64';
    try {
      await this.gcp.addSecretVersion(name, randomBytes(bytes).toString(encoding));
    } catch (err) {
      throw new HttpError(502, `secret manager: ${err.message}`);
    }
    const versionCount = await this.countVersions(name);
    await this.audit.append({
      slug: this.auditSlugFor(cls),
      event: 'secret.rotated',
      actor,
      subject: name,
      data: {
        name,
        family: cls.family,
        server: cls.server || null,
        versionCount,
        requestId,
        bytes,
        encoding,
      },
    });
    return { name, family: cls.family, versionCount, bytes, encoding };
  }

  /**
   * Who may enter a value for `name`, and how (secret entry). Returns { cls, mode, meta, versionCount } where mode is
   * `placeholder` (rule a: an existing container labelled axle-kind=placeholder) or `integration` (rule b: a declared
   * int--<server>--<slug>--<KEY> of a catalogued server, created when absent). Throws 403/404/409 with a
   * `secret.value_denied` audit record (name and reason, never a value). Principals:
   *   human hub-admin bound to hub         any name the rules allow
   *   human spoke-admin bound to tenant:X  int--<server>--X--<KEY> and tenant--X--<KEY> placeholders only
   *   anything else (hub token, hub-agent, tenant token, runner, other humans)   refused: agents never set values
   */
  async authorizeValueWrite(name, principal) {
    if (!this.enabled) throw new HttpError(503, 'secret provision is not configured');
    const cls = classifySecretName(name);
    const auditSlug = cls.family === 'other' ? this.hubSlug : this.auditSlugFor(cls);
    const deny = (reason, status = 403) =>
      this.denyValue(name, principal, auditSlug, reason, status);
    if (principal?.kind !== 'human')
      return deny(
        'secret values are entered by a person signed in to Pulse; agent and service tokens cannot set them',
      );
    if (!Array.isArray(principal.scopes) || !principal.scopes.includes('secrets:write-value'))
      return deny('scope secrets:write-value required');
    const hubAdmin = principal.role === 'hub-admin' && principal.binding === 'hub';
    const spokeSlug =
      principal.role === 'spoke-admin' &&
      typeof principal.binding === 'string' &&
      principal.binding.startsWith('tenant:')
        ? principal.binding.slice('tenant:'.length)
        : null;
    if (!hubAdmin && !spokeSlug)
      return deny('only a hub admin, or a spoke admin for its own tenant, may enter secret values');
    if (cls.family === 'other')
      return deny(
        'name is outside tenant--<slug>--KEY, int--<server>--<slug>--KEY and platform--<group>--KEY (admin-- and other names are never written)',
      );
    if (this.policy.deny.some((d) => name.startsWith(d)))
      return deny(
        'name is protected (control-plane or provider secret); a person changes it in Secret Manager',
      );
    if (spokeSlug) {
      if (cls.family === 'platform') return deny('platform-- secrets are entered by a hub admin');
      if (cls.slug !== spokeSlug) return deny('name belongs to another tenant');
    }
    let meta;
    try {
      meta = await this.gcp.getSecret(name);
    } catch (err) {
      log.warn('secret value: metadata read failed', { name, status: statusOf(err) });
      throw new HttpError(502, 'secret manager could not be read');
    }
    const declared = cls.family === 'int' && isIntegrationKey(cls.server, cls.key);
    if (meta) {
      const kind = meta.labels?.['axle-kind'];
      // Generated values are the Control API's own; they change only through an approved secret-rotate request.
      if (kind === 'generate')
        return deny(
          'this secret is generated by the Control API; rotate it with a secret-rotate request instead',
          409,
        );
      if (kind === 'placeholder')
        return { cls, mode: 'placeholder', meta, versionCount: await this.countVersions(name) };
      if (kind === 'human' && hubAdmin)
        return { cls, mode: 'human', meta, versionCount: await this.countVersions(name) };
      if (spokeSlug && cls.family === 'tenant')
        return deny('a spoke admin may fill tenant-- placeholders only', 409);
      if (!declared)
        return deny(
          'only placeholders, human-managed secrets, and declared integration credentials (int--<server>--<slug>--<KEY>) accept a value here',
          409,
        );
    } else {
      if (cls.family !== 'int')
        return deny(
          'no placeholder with this name exists; ask a hub agent to provision it as a placeholder first',
          404,
        );
      if (!declared)
        return deny(`${cls.key} is not a declared credential of integration ${cls.server}`, 404);
    }
    // Rule (b): the server must be in the fleet MCP catalog, and the tenant must exist.
    const catalog = await this.catalog();
    if (!catalog)
      throw new HttpError(503, 'MCP catalog unavailable (GitHub App / FLEET_REPO not configured)');
    if (!catalog.has(cls.server))
      return deny(`integration server ${cls.server} is not in the fleet MCP catalog`, 404);
    if (cls.slug !== this.hubSlug && this.tenants && !(await this.tenants.get(cls.slug)))
      return deny('unknown tenant', 404);
    return {
      cls,
      mode: 'integration',
      meta,
      versionCount: meta ? await this.countVersions(name) : 0,
    };
  }

  async denyValue(name, principal, slug, reason, status) {
    await this.audit.append({
      slug: slug || this.hubSlug,
      event: 'secret.value_denied',
      actor: actorOf(principal),
      subject: String(name).slice(0, NAME_MAX),
      data: { name: String(name).slice(0, NAME_MAX), reason, status },
    });
    throw new HttpError(status, reason);
  }

  /** Per-person rate check for value writes (keyed by the token subject, not by the e-mail text). */
  valueRateCheck(principal) {
    const key = `human:${principal?.subject || principal?.email || 'unknown'}`;
    const now = this.now();
    this.valueCalls ||= new Map();
    const recent = (this.valueCalls.get(key) || []).filter((t) => now - t < 3600_000);
    if (recent.length >= VALUE_RATE_PER_HOUR) return false;
    recent.push(now);
    this.valueCalls.set(key, recent);
    return true;
  }

  /**
   * The preview a person sees before Confirm (and the check `POST /api/confirmations` runs before it issues a
   * confirmation for `secret.value.set`): what the write will do, never a value.
   */
  async previewValueWrite(name, principal) {
    const { cls, mode, meta, versionCount } = await this.authorizeValueWrite(name, principal);
    const tenant = cls.family === 'platform' ? null : cls.slug;
    const effect =
      mode === 'placeholder'
        ? `Adds a new version to the placeholder ${name}${versionCount ? ' (replacing the current value for whatever reads the latest version)' : ''}.`
        : mode === 'human'
          ? `Adds a new version to the human-managed secret ${name} (replacing the current value for whatever reads the latest version).`
          : `${meta ? 'Adds a new version to' : 'Creates'} the ${cls.server} credential ${cls.key} for ${tenant}${meta ? '' : ' and stores the value as its first version'}.`;
    return {
      name,
      family: cls.family,
      server: cls.server || null,
      tenant,
      mode,
      exists: Boolean(meta),
      versionCount: Number.isInteger(versionCount) ? versionCount : null,
      effect: `${effect} The value is write-only: nobody can view it in Pulse after saving.`,
      auditEvent: 'secret.value.set',
      auditStream: this.auditSlugFor(cls),
    };
  }

  /**
   * POST /api/secrets/:name/value: one new version holding the value a person typed. `consumeConfirmation(name)` is
   * the caller's one-use confirmation check (app.js, bound to the person, VALUE_ACTION and the name); it runs after
   * the name rules and before any write. Returns { name, version, createdAt } only.
   */
  async setValue(name, body, principal, { consumeConfirmation }) {
    if (!this.enabled) throw new HttpError(503, 'secret provision is not configured');
    // Principal first: an agent or service token is refused (and audited) whatever its body holds.
    if (principal?.kind !== 'human') await this.authorizeValueWrite(name, principal);
    const input = validateValueInput(body);
    if (!this.valueRateCheck(principal))
      return this.denyValue(
        name,
        principal,
        this.hubSlug,
        'secret value rate limit reached for this person',
        429,
      );
    const { cls, mode, meta } = await this.authorizeValueWrite(name, principal);
    const auditSlug = this.auditSlugFor(cls);
    if (!input.confirmationId)
      throw new HttpError(
        403,
        'confirmation required: POST /api/confirmations {action: "secret.value.set", name}, accept it, then send its confirmationId',
      );
    await consumeConfirmation(name, input.confirmationId);
    const actor = actorOf(principal);
    const base = {
      name,
      family: cls.family,
      server: cls.server || null,
      tenant: cls.family === 'platform' ? null : cls.slug,
      mode,
    };
    if (!meta) {
      const labels = {
        'axle-managed-by': 'control-api',
        'axle-kind': 'human',
        'axle-prefix': 'int',
        'axle-integration': cls.server,
        'axle-tenant': cls.slug,
        'axle-entered-by': labelSafe(principal.email),
      };
      try {
        await this.gcp.createSecret(name, labels);
      } catch (err) {
        log.error('secret value: create failed', { name, status: statusOf(err) });
        throw new HttpError(502, 'secret manager refused to create the secret; nothing was stored');
      }
    }
    let versionName;
    try {
      versionName = await this.gcp.addSecretVersion(name, input.value);
    } catch (err) {
      log.error('secret value: version add failed', { name, status: statusOf(err) });
      await this.audit.append({
        slug: auditSlug,
        event: 'secret.value_failed',
        actor,
        subject: name,
        data: { ...base, stage: 'addVersion' },
      });
      throw new HttpError(502, 'secret manager refused the new version; nothing was stored');
    }
    const version = /\/versions\/(\d{1,12})$/.exec(String(versionName || ''))?.[1] || null;
    const createdAt = new Date(this.now()).toISOString();
    await this.audit.append({
      slug: auditSlug,
      event: 'secret.value.set',
      actor,
      subject: name,
      data: {
        ...base,
        version,
        created: !meta,
        size: valueSizeBucket(Buffer.byteLength(input.value, 'utf8')),
        ...(input.note ? { note: input.note } : {}),
      },
    });
    return { name, version, createdAt };
  }

  /**
   * POST /api/secrets/create (#2303): human hub-admin creates a new tenant--, int--, or policy-allowlisted
   * platform-- secret and writes version 1 atomically (either a supplied value or a server-generated random value).
   * Protected prefixes (BUILTIN_DENY / policy.deny) and non-human principals are always refused and audited.
   * Never returns, logs, or audits the secret value.
   */
  async createWithValue(body, principal) {
    if (!this.enabled) throw new HttpError(503, 'secret provision is not configured');
    const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
    const deny = (reason, status = 403, slug = this.hubSlug) =>
      this.denyValue(rawName || '(missing)', principal, slug, reason, status);
    if (
      principal?.kind !== 'human' ||
      principal.role !== 'hub-admin' ||
      principal.binding !== 'hub'
    )
      return deny('only a signed-in hub admin may create secrets directly from Hub Pulse');
    if (!Array.isArray(principal.scopes) || !principal.scopes.includes('secrets:write-value'))
      return deny('scope secrets:write-value required');
    if (!this.valueRateCheck(principal))
      return deny('secret value rate limit reached for this person', 429);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new HttpError(400, 'body must be an object');
    const allowedKeys = ['name', 'value', 'generate', 'bytes', 'encoding', 'note'];
    const unknown = Object.keys(body).filter((k) => !allowedKeys.includes(k));
    if (unknown.length)
      throw new HttpError(
        400,
        `unknown field(s): ${unknown.map((k) => String(k).slice(0, 40)).join(', ')}`,
      );
    if (!rawName) throw new HttpError(400, 'name is required');
    const cls = classifySecretName(rawName);
    const auditSlug = cls.family === 'other' ? this.hubSlug : this.auditSlugFor(cls);
    if (cls.family === 'other')
      return deny(
        'name must match tenant--<slug>--<KEY>, int--<server>--<slug>--<KEY>, or platform--<group>--<KEY>',
        403,
        auditSlug,
      );
    if (this.policy.deny.some((d) => rawName.startsWith(d)))
      return deny(
        'name is protected (control-plane or provider secret); it cannot be created from Pulse',
        403,
        auditSlug,
      );
    if (cls.family === 'platform' && !this.policy.platformNames.includes(cls.prefix))
      return deny(`platform prefix ${cls.prefix} is not in the provision policy`, 403, auditSlug);
    if (cls.family === 'tenant' || cls.family === 'int') {
      if (cls.slug !== this.hubSlug && this.tenants && !(await this.tenants.get(cls.slug)))
        return deny('unknown tenant', 404, auditSlug);
    }
    if (cls.family === 'int' && this.catalogEnabled) {
      const catalog = await this.catalog();
      if (catalog && !catalog.has(cls.server))
        return deny(
          `integration server ${cls.server} is not in the fleet MCP catalog`,
          403,
          auditSlug,
        );
    }
    const generate = body.generate === true;
    const bytes = body.bytes === undefined ? 32 : Number(body.bytes);
    const encoding = body.encoding === undefined ? 'base64' : String(body.encoding);
    let secretValue;
    if (generate) {
      if (body.value !== undefined && body.value !== '')
        throw new HttpError(400, 'provide either value or generate=true, not both');
      if (!Number.isInteger(bytes) || bytes < 16 || bytes > 64)
        throw new HttpError(400, 'bytes must be an integer between 16 and 64');
      if (!ENCODINGS.includes(encoding))
        throw new HttpError(400, `encoding must be one of ${ENCODINGS.join(', ')}`);
      secretValue = randomBytes(bytes).toString(encoding);
    } else {
      if (typeof body.value !== 'string') throw new HttpError(400, 'value must be a string');
      if (!body.value.trim()) throw new HttpError(400, 'value is empty');
      if (Buffer.byteLength(body.value, 'utf8') > VALUE_MAX_BYTES)
        throw new HttpError(413, `value is larger than ${VALUE_MAX_BYTES / 1024} KiB`);
      secretValue = body.value;
    }
    let note =
      typeof body.note === 'string'
        ? body.note
            // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
            .replace(/[\u0000-\u001f\u007f]+/g, ' ')
            .trim()
            .slice(0, NOTE_MAX)
        : '';
    if (note && (note.includes(secretValue) || secretValue.includes(note))) note = '';

    let existing;
    try {
      existing = await this.gcp.getSecret(rawName);
    } catch (err) {
      log.warn('secret create: metadata read failed', { name: rawName, status: statusOf(err) });
      throw new HttpError(502, 'secret manager could not be read');
    }
    if (existing)
      return deny(
        'secret already exists; update its value from the Secrets list instead',
        409,
        auditSlug,
      );

    const kind = generate ? 'generate' : 'human';
    const labels = {
      'axle-managed-by': 'control-api',
      'axle-kind': kind,
      'axle-prefix': cls.family,
      ...(cls.family === 'int' ? { 'axle-integration': cls.server } : {}),
      ...(cls.family !== 'platform' ? { 'axle-tenant': cls.slug } : {}),
      ...(generate ? { 'axle-bytes': String(bytes), 'axle-encoding': encoding } : {}),
      'axle-entered-by': labelSafe(principal.email),
    };
    let created;
    try {
      created = await this.gcp.createSecret(rawName, labels);
    } catch (err) {
      log.error('secret create: container create failed', { name: rawName, status: statusOf(err) });
      throw new HttpError(502, 'secret manager refused to create the secret; nothing was stored');
    }
    if (!created)
      return deny(
        'secret already exists; update its value from the Secrets list instead',
        409,
        auditSlug,
      );

    let versionName;
    try {
      versionName = await this.gcp.addSecretVersion(rawName, secretValue);
    } catch (err) {
      log.error('secret create: version add failed', { name: rawName, status: statusOf(err) });
      await this.audit.append({
        slug: auditSlug,
        event: 'secret.value_failed',
        actor: actorOf(principal),
        subject: rawName,
        data: { name: rawName, family: cls.family, kind, stage: 'addVersion' },
      });
      throw new HttpError(502, 'secret manager refused the first version; nothing was stored');
    }
    const version = /\/versions\/(\d{1,12})$/.exec(String(versionName || ''))?.[1] || '1';
    const createdAt = new Date(this.now()).toISOString();
    await this.audit.append({
      slug: auditSlug,
      event: 'secret.created',
      actor: actorOf(principal),
      subject: rawName,
      data: {
        name: rawName,
        family: cls.family,
        server: cls.server || null,
        tenant: cls.family === 'platform' ? null : cls.slug,
        kind,
        version,
        size: valueSizeBucket(Buffer.byteLength(secretValue, 'utf8')),
        ...(note ? { note } : {}),
      },
    });
    return { name: rawName, family: cls.family, kind, version, createdAt };
  }

  async countVersions(name) {
    try {
      return await this.gcp.countSecretVersions(name);
    } catch (err) {
      log.warn('secret version count failed', { name, error: err.message });
      return null;
    }
  }

  /**
   * GET /api/secrets?view=metadata (hub Pulse Secrets page): names and metadata of platform--, tenant-- and int--
   * secrets across the project, optionally narrowed by `prefix`, `tenant` (tenant--<slug>-- and int--*--<slug>--)
   * and `q` (name contains, case-insensitive). Version metadata comes from versions.list; no value is read.
   * Audited `secrets.list` on the hub stream with the filter and counts only (no names).
   */
  async inventory({ prefix = '', tenant = '', q = '', migration = '' } = {}, principal) {
    if (!this.enabled) throw new HttpError(503, 'secret provision is not configured');
    // Expected-name sources run alongside the Secret Manager listing; each degrades to `unavailable` on its own.
    const expectedP = Promise.all([this.expectedFromRequests(), this.externalSecretRefs()]);
    const needle = q.toLowerCase();
    const wanted = (name) => {
      const scope = inventoryScopeOf(name);
      if (!scope) return null;
      if (prefix && !name.startsWith(prefix)) return null;
      if (tenant && scope.tenant !== tenant) return null;
      if (needle && !name.toLowerCase().includes(needle)) return null;
      return scope;
    };
    let secrets;
    try {
      try {
        // Server-side narrowing hint only (`wanted` decides); a rejected filter falls back to the full listing.
        const hint = tenant ? `--${tenant}--` : prefix;
        secrets = await this.gcp.listSecrets({ filter: hint ? `name:"${hint}"` : '' });
      } catch (err) {
        log.warn('secret list filter rejected; listing unfiltered', { error: err.message });
        secrets = await this.gcp.listSecrets({});
      }
    } catch (err) {
      throw new HttpError(502, `secret manager: ${err.message}`);
    }
    const migrationOf = (labels) => MIGRATION_LABEL_KEYS.some((k) => labels?.[k] === migration);
    const present = new Set(secrets.map((s) => s.name));
    const matched = [];
    for (const s of secrets) {
      const scope = wanted(s.name);
      if (scope && (!migration || migrationOf(s.labels))) matched.push({ s, scope });
    }
    const [fromRequests, fromCluster] = await expectedP;
    const refsByKey = new Map();
    for (const r of fromCluster.refs || []) {
      const list = refsByKey.get(r.key) || [];
      if (!list.some((x) => x.namespace === r.namespace && x.name === r.name)) list.push(r);
      refsByKey.set(r.key, list);
    }
    for (const list of refsByKey.values())
      list.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name));
    const unavailable = {};
    if (fromCluster.unavailable) unavailable.externalSecrets = fromCluster.unavailable;
    if (fromRequests.unavailable) unavailable.requests = fromRequests.unavailable;
    matched.sort((a, b) => a.s.name.localeCompare(b.s.name));
    const truncated = matched.length > INVENTORY_MAX;
    const page = matched.slice(0, INVENTORY_MAX);
    const items = await mapLimit(page, INVENTORY_FAN_OUT, async ({ s, scope }) => {
      let versions = null;
      try {
        versions = await this.gcp.listSecretVersionsMeta(s.name);
      } catch (err) {
        log.warn('secret version metadata failed', { name: s.name, error: err.message });
      }
      return inventoryRow(s, scope, versions, {
        protectedName: this.policy.deny.some((d) => s.name.startsWith(d)),
        references: fromCluster.refs ? refsByKey.get(s.name) || [] : null,
      });
    });
    // Expected but missing: an expected name (open request or ExternalSecret) within the filters that is absent from
    // Secret Manager, or listed here with no enabled version. Absent names carry no labels, so a migration filter
    // keeps only the listed rows.
    const expected = [
      ...fromRequests.refs,
      ...(fromCluster.refs || []).map((r) => ({
        name: r.key,
        source: 'externalsecret',
        ref: `${r.namespace}/${r.name}`,
      })),
    ];
    const rowsByName = new Map(items.map((r) => [r.name, r]));
    const missingAll = [];
    const seen = new Set();
    for (const e of expected) {
      if (!wanted(e.name)) continue;
      const row = rowsByName.get(e.name);
      let reason = null;
      if (!present.has(e.name)) reason = migration ? null : 'absent';
      else if (row && row.noEnabledVersion === true) reason = 'no-enabled-version';
      const id = `${e.name}\u0000${e.source}\u0000${e.ref}`;
      if (!reason || seen.has(id)) continue;
      seen.add(id);
      missingAll.push({ name: e.name, source: e.source, ref: e.ref, reason });
    }
    missingAll.sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.source.localeCompare(b.source) ||
        a.ref.localeCompare(b.ref),
    );
    const missing = missingAll.slice(0, MISSING_MAX);
    const missingTruncated = missingAll.length > MISSING_MAX;
    const counts = { platform: 0, tenant: 0 };
    for (const r of items) counts[r.scope] += 1;
    const filter = {
      prefix: prefix || null,
      tenant: tenant || null,
      q: q || null,
      migration: migration || null,
    };
    await this.audit.append({
      slug: this.hubSlug,
      event: 'secrets.list',
      actor: actorOf(principal),
      subject: 'secrets',
      data: {
        view: 'metadata',
        filter,
        count: items.length,
        platform: counts.platform,
        tenant: counts.tenant,
        truncated,
        missing: missing.length,
        unavailable: Object.keys(unavailable),
      },
    });
    return {
      view: 'metadata',
      filter,
      count: items.length,
      truncated,
      items,
      missing,
      missingTruncated,
      unavailable,
    };
  }

  /** GET: metadata (name, family, versionCount, createdAt, labels) for the route's names. Never a payload. */
  async list(routeSlug, principal = null) {
    if (!this.enabled) throw new HttpError(503, 'secret provision is not configured');
    const catalog = routeSlug === null ? await this.catalog() : null;
    const wanted = (name) => {
      const cls = classifySecretName(name);
      if (cls.family === 'other') return false;
      if (this.policy.deny.some((d) => name.startsWith(d))) return false;
      if (routeSlug !== null && routeSlug === this.hubSlug)
        return cls.family === 'tenant' && cls.slug === routeSlug;
      if (routeSlug !== null)
        return (cls.family === 'tenant' || cls.family === 'int') && cls.slug === routeSlug;
      if (cls.family === 'int')
        return cls.slug === this.hubSlug && (!catalog || catalog.has(cls.server));
      return cls.family === 'platform' && this.policy.platformNames.includes(cls.prefix);
    };
    // The server-side filter is a narrowing hint only (the predicate above decides); a filter the API rejects
    // falls back to the unfiltered, paginated listing.
    let secrets;
    try {
      try {
        secrets = await this.gcp.listSecrets({
          filter: routeSlug !== null ? `name:"--${routeSlug}--"` : '',
        });
      } catch (err) {
        log.warn('secret list filter rejected; listing unfiltered', { error: err.message });
        secrets = await this.gcp.listSecrets({});
      }
    } catch (err) {
      throw new HttpError(502, `secret manager: ${err.message}`);
    }
    const out = [];
    for (const s of secrets) {
      if (!wanted(s.name)) continue;
      const cls = classifySecretName(s.name);
      out.push({
        name: s.name,
        family: cls.family,
        server: cls.server || null,
        createdAt: s.createTime || null,
        labels: s.labels || {},
        versionCount: await this.countVersions(s.name),
      });
      if (out.length >= 200) break;
    }
    // Every list is audited (PULSE-SECRETS): the route and the count, never names or values.
    await this.audit.append({
      slug: routeSlug || this.hubSlug,
      event: 'secrets.list',
      actor: actorOf(principal),
      subject: 'secrets',
      data: { view: 'route', route: routeSlug === null ? 'hub' : 'tenant', count: out.length },
    });
    return out;
  }
}

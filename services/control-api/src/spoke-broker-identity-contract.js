// D4.3 spoke broker identity contract.
// Pure module: no I/O, no imports, no globals. Secret-free by construction.
// It names the per-spoke hub agent, decides readiness, and decides which spoke
// actions that actor may take. It grants no runtime permission. There is no
// separate credential: hub_conversation already authenticates the caller, and
// Microsoft calls use the spoke's existing app-only Entra application.
// Commissioning is config (state ready, kill switch off). Disabled, revoked,
// unready, or kill-switched identities refuse before any transport.

export const IDENTITY_LABEL = 'Hub agent';
export const ACTOR = 'hub-agent';
export const MICROSOFT_AUTH = 'app-only';

// The fetch the control-api runner already performs. Not an MCP tool.
// list_sites and list_drives are read-only metadata. sharepoint_download_file is
// allowed only for a drive/item pair named with a site/media path this fetch accepts.
export const SPOKE_ACTIONS = Object.freeze({
  FETCH_SHAREPOINT: 'runner_fetch_sharepoint',
  CREATE_SITE: 'sharepoint_create_site',
});

export const RUNNER_FETCH_TOOLS = Object.freeze([
  'sharepoint_list_sites',
  'sharepoint_list_drives',
  'sharepoint_download_file',
]);

export const ALLOWED_ACTIONS = Object.freeze([
  SPOKE_ACTIONS.FETCH_SHAREPOINT,
  ...RUNNER_FETCH_TOOLS,
  SPOKE_ACTIONS.CREATE_SITE,
]);

export const REFUSAL_CODES = Object.freeze({
  INVALID_SCHEMA: 'invalid_schema',
  SECRET_FIELD: 'secret_field',
  NOT_READY: 'identity_not_ready',
  DISABLED: 'identity_disabled',
  REVOKED: 'identity_revoked',
  KILL_SWITCH: 'kill_switch',
  ACTOR_REFUSED: 'actor_refused',
  ACTION_REFUSED: 'action_refused',
  TENANT_MISMATCH: 'tenant_mismatch',
  TEMPLATE_REFUSED: 'template_refused',
  FILE_REFUSED: 'file_refused',
});

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const NAME_RE = /^[A-Za-z][A-Za-z .'-]{0,63}$/;
const TEMPLATE_RE = /^[a-z][a-z0-9-]{0,40}$/;
const SECRET_KEY = /(secret|token|password|credential|private[-_]?key|api[-_]?key|bearer)/i;
const ADMIN_AGENT_RE = /(^|[\s-])admin($|[\s-])/i;
const STATES = new Set(['declared', 'ready', 'disabled', 'revoked']);
const RECORD_KEYS = new Set(['spoke', 'name', 'label', 'state', 'killSwitch']);
const MEDIA_PREFIX = 'site/media/';
// Same extensions the runner fetch op accepts. SVG is script-capable and stays a write op.
export const MEDIA_EXTENSIONS = Object.freeze([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'ico',
  'bmp',
  'tif',
  'tiff',
  'heic',
  'heif',
  'pdf',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'ttc',
]);
const MEDIA_EXT = new Set(MEDIA_EXTENSIONS);
export const MAX_FETCH_GRANTS = 8;
export const MAX_FETCH_GRANT_CHARS = 4096;

function refusal(code, detail) {
  return { ok: false, code, detail };
}

function accept(value) {
  return { ok: true, value };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findSecretKey(value, path) {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (SECRET_KEY.test(key)) return path ? `${path}.${key}` : key;
    if (isPlainObject(value[key])) {
      const nested = findSecretKey(value[key], path ? `${path}.${key}` : key);
      if (nested) return nested;
    }
  }
  return null;
}

export function identityName(spoke) {
  if (!SLUG_RE.test(spoke || '')) return null;
  return `hub-agent-${spoke}`;
}

function displayName(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!NAME_RE.test(text) || ADMIN_AGENT_RE.test(text)) return null;
  return text
    .split(/([\s-])/)
    .map((part) => (/^[A-Za-z]/.test(part) ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join('');
}

/** Title-cased person label from an email local part. The domain is dropped. */
export function personLabel(email) {
  const raw = typeof email === 'string' ? email.trim() : '';
  const at = raw.indexOf('@');
  if (at < 1) return null;
  const local = raw
    .slice(0, at)
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
  return displayName(local);
}

export function declareIdentity(spoke) {
  const name = identityName(spoke);
  if (!name) return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'spoke must be a slug');
  return accept(
    Object.freeze({
      spoke,
      name,
      label: IDENTITY_LABEL,
      state: 'declared',
      killSwitch: true,
    }),
  );
}

function recordShape(input) {
  if (!isPlainObject(input))
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'identity must be an object');
  const secretPath = findSecretKey(input);
  if (secretPath) return refusal(REFUSAL_CODES.SECRET_FIELD, `secret-shaped field ${secretPath}`);
  const unknown = Object.keys(input).filter((key) => !RECORD_KEYS.has(key));
  if (unknown.length)
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, `unknown identity field ${unknown[0]}`);
  const spoke = input.spoke;
  const name = identityName(spoke);
  if (!name) return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'spoke must be a slug');
  if (input.name !== name) return refusal(REFUSAL_CODES.INVALID_SCHEMA, `name must be ${name}`);
  if (input.label !== IDENTITY_LABEL)
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, `label must be ${IDENTITY_LABEL}`);
  if (!STATES.has(input.state))
    return refusal(
      REFUSAL_CODES.INVALID_SCHEMA,
      'state must be declared, ready, disabled, or revoked',
    );
  if (typeof input.killSwitch !== 'boolean')
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'killSwitch must be true or false');
  return null;
}

/**
 * Fail closed before transport. Revoked and disabled refuse even when the
 * kill switch is off. A declared identity is not commissioned. A ready
 * identity still refuses when either kill switch is on.
 */
export function preflight(record, { killSwitch } = {}) {
  if (record == null) return refusal(REFUSAL_CODES.NOT_READY, 'hub agent identity is not declared');
  const shape = recordShape(record);
  if (shape) return shape;
  if (record.state === 'revoked')
    return refusal(REFUSAL_CODES.REVOKED, `hub agent identity ${record.name} is revoked`);
  if (record.state === 'disabled')
    return refusal(REFUSAL_CODES.DISABLED, `hub agent identity ${record.name} is disabled`);
  if (record.state !== 'ready')
    return refusal(
      REFUSAL_CODES.NOT_READY,
      `hub agent identity ${record.name} is not commissioned`,
    );
  if (killSwitch === true || record.killSwitch === true)
    return refusal(REFUSAL_CODES.KILL_SWITCH, `hub agent identity ${record.name} is switched off`);
  return accept(Object.freeze({ ...record }));
}

export function auditAttribution({ hubAgent, person } = {}) {
  const name = displayName(hubAgent);
  const who = displayName(person);
  if (!name)
    return refusal(
      REFUSAL_CODES.INVALID_SCHEMA,
      'hub agent name must be a display name and must not be an admin identity',
    );
  if (!who) return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'person must be a display name');
  return accept(`Hub agent (${name}) for ${who}`);
}

export function stampTurnActor({ spoke, hubAgent, person } = {}) {
  const name = identityName(spoke);
  if (!name) return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'spoke must be a slug');
  const audit = auditAttribution({ hubAgent, person });
  if (!audit.ok) return audit;
  return accept(
    Object.freeze({
      kind: ACTOR,
      actor: ACTOR,
      identity: name,
      label: IDENTITY_LABEL,
      hubAgent: displayName(hubAgent),
      onBehalfOf: displayName(person),
      audit: audit.value,
      tenant: spoke,
    }),
  );
}

export function validateTurnStamp(stamp) {
  if (!isPlainObject(stamp))
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'hub agent stamp must be an object');
  const secretPath = findSecretKey(stamp);
  if (secretPath) return refusal(REFUSAL_CODES.SECRET_FIELD, `secret-shaped field ${secretPath}`);
  const again = stampTurnActor({
    spoke: stamp.tenant,
    hubAgent: stamp.hubAgent,
    person: stamp.onBehalfOf,
  });
  if (!again.ok) return again;
  for (const key of ['kind', 'actor', 'identity', 'label', 'audit']) {
    if (stamp[key] !== again.value[key])
      return refusal(
        REFUSAL_CODES.INVALID_SCHEMA,
        `stamp ${key} does not match the hub agent identity`,
      );
  }
  return again;
}

function actorValue(actor) {
  if (actor === ACTOR) return ACTOR;
  if (isPlainObject(actor) && actor.actor === ACTOR && actor.kind === ACTOR) return ACTOR;
  return null;
}

/** A path the runner fetch op would accept: site/media/<file>, media extension, no dot segments. */
function mediaPath(path) {
  if (typeof path !== 'string' || path.length < 1 || path.length > 200) return null;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return null;
  const parts = path.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  if (!path.startsWith(MEDIA_PREFIX) || path.length === MEDIA_PREFIX.length) return null;
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(parts[parts.length - 1]);
  const ext = m ? m[1].toLowerCase() : '';
  if (!MEDIA_EXT.has(ext)) return null;
  return path;
}

/** A SharePoint id, never a URL, path, or sharing link. Same shape the runner accepts. */
function sharePointId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (id.length < 1 || id.length > 512) return null;
  if (
    /[\s\\/]/.test(id) ||
    id.includes('://') ||
    id.includes('?') ||
    id.includes('#') ||
    /^https?:/i.test(id)
  )
    return null;
  return id;
}

/**
 * Canonical `x-axle-hub-agent-fetch` value: a JSON list of
 * `{drive_id, item_id, path}` the runner fetch would accept. Null when any
 * entry is not that shape. The header carries no URL and no secret.
 */
export function encodeFetchGrants(grants) {
  if (!Array.isArray(grants) || grants.length < 1 || grants.length > MAX_FETCH_GRANTS) return null;
  const out = [];
  for (const grant of grants) {
    if (!isPlainObject(grant)) return null;
    const path = mediaPath(grant.path);
    const drive = sharePointId(grant.driveId ?? grant.drive_id);
    const item = sharePointId(grant.itemId ?? grant.item_id);
    if (!path || !drive || !item) return null;
    out.push({ drive_id: drive, item_id: item, path });
  }
  const text = JSON.stringify(out);
  if (text.length > MAX_FETCH_GRANT_CHARS) return null;
  return text;
}

/** Inverse of encodeFetchGrants. Extra keys, URLs, and non-media paths are null. */
export function parseFetchGrants(raw) {
  if (typeof raw !== 'string' || raw.length < 2 || raw.length > MAX_FETCH_GRANT_CHARS) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(data) || data.length < 1 || data.length > MAX_FETCH_GRANTS) return null;
  const out = [];
  for (const entry of data) {
    if (!isPlainObject(entry)) return null;
    const keys = Object.keys(entry);
    if (
      keys.length !== 3 ||
      keys.some((key) => key !== 'drive_id' && key !== 'item_id' && key !== 'path')
    )
      return null;
    const path = mediaPath(entry.path);
    const drive = sharePointId(entry.drive_id);
    const item = sharePointId(entry.item_id);
    if (!path || !drive || !item) return null;
    out.push({ driveId: drive, itemId: item, path });
  }
  const again = encodeFetchGrants(out);
  if (again == null) return null;
  return out;
}

/**
 * Spoke tool decision. Own tenant only. The allowlist is the safety boundary
 * because Microsoft calls use the spoke's existing app-only Entra application.
 * The fetch action is the runner op `{op: fetch, path: site/media/<file>, sharepoint: {drive_id, item_id}}`
 * and only when fetchSources includes sharepoint. list_sites and list_drives are
 * metadata. sharepoint_download_file is that same path and those same ids.
 * Anything else refuses. A kill switch refuses even an allowlisted action.
 */
export function checkSpokeAction({
  actor,
  action,
  tenant,
  spoke,
  killSwitch,
  template,
  approvedTemplates,
  path,
  driveId,
  itemId,
  fetchSources,
} = {}) {
  if (actorValue(actor) !== ACTOR)
    return refusal(REFUSAL_CODES.ACTOR_REFUSED, 'actor is not the hub agent');
  const name = identityName(spoke);
  if (!name) return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'spoke must be a slug');
  if (typeof tenant !== 'string' || tenant !== spoke)
    return refusal(REFUSAL_CODES.TENANT_MISMATCH, 'hub agent acts only in its own spoke');
  if (killSwitch === true)
    return refusal(REFUSAL_CODES.KILL_SWITCH, `hub agent identity ${name} is switched off`);
  if (!ALLOWED_ACTIONS.includes(action))
    return refusal(REFUSAL_CODES.ACTION_REFUSED, 'hub agent action is not on the allowlist');
  if (action === SPOKE_ACTIONS.FETCH_SHAREPOINT) {
    const media = mediaPath(path);
    if (!media)
      return refusal(
        REFUSAL_CODES.FILE_REFUSED,
        'hub agent may fetch one media file under site/media/',
      );
    const drive = sharePointId(driveId);
    const item = sharePointId(itemId);
    if (!drive || !item)
      return refusal(
        REFUSAL_CODES.FILE_REFUSED,
        'hub agent sharepoint source must be drive and item ids, not a url',
      );
    if (!Array.isArray(fetchSources) || !fetchSources.includes('sharepoint')) {
      return refusal(
        REFUSAL_CODES.ACTION_REFUSED,
        'sharepoint fetch is off (fetchSources does not include sharepoint)',
      );
    }
    return accept(
      Object.freeze({
        actor: ACTOR,
        action,
        tenant: spoke,
        identity: name,
        microsoftAuth: MICROSOFT_AUTH,
        path: media,
        driveId: drive,
        itemId: item,
      }),
    );
  }
  if (action === 'sharepoint_list_sites' || action === 'sharepoint_list_drives') {
    return accept(
      Object.freeze({
        actor: ACTOR,
        action,
        tenant: spoke,
        identity: name,
        microsoftAuth: MICROSOFT_AUTH,
        scope: 'metadata',
      }),
    );
  }
  if (action === 'sharepoint_download_file') {
    const media = mediaPath(path);
    const drive = sharePointId(driveId);
    const item = sharePointId(itemId);
    if (!media || !drive || !item) {
      return refusal(
        REFUSAL_CODES.FILE_REFUSED,
        'hub agent may download only a media file named on this turn',
      );
    }
    return accept(
      Object.freeze({
        actor: ACTOR,
        action,
        tenant: spoke,
        identity: name,
        microsoftAuth: MICROSOFT_AUTH,
        path: media,
        driveId: drive,
        itemId: item,
      }),
    );
  }
  if (action === SPOKE_ACTIONS.CREATE_SITE) {
    const kind = typeof template === 'string' ? template.trim() : '';
    const approved = Array.isArray(approvedTemplates) ? approvedTemplates : [];
    if (!TEMPLATE_RE.test(kind) || !approved.includes(kind)) {
      return refusal(
        REFUSAL_CODES.TEMPLATE_REFUSED,
        'hub agent may create a site only from an approved template',
      );
    }
  }
  return accept(
    Object.freeze({
      actor: ACTOR,
      action,
      tenant: spoke,
      identity: name,
      microsoftAuth: MICROSOFT_AUTH,
    }),
  );
}

/** Fleet values hubAgentIdentity -> a contract record. Missing means not declared. */
export function identityFromSpokeValues(doc, spoke) {
  const name = identityName(spoke);
  if (!name) return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'spoke must be a slug');
  const raw = doc?.hubAgentIdentity;
  if (raw == null) return refusal(REFUSAL_CODES.NOT_READY, 'hub agent identity is not declared');
  if (!isPlainObject(raw))
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'hubAgentIdentity must be an object');
  const secretPath = findSecretKey(raw);
  if (secretPath) return refusal(REFUSAL_CODES.SECRET_FIELD, `secret-shaped field ${secretPath}`);
  const unknown = Object.keys(raw).filter((key) => key !== 'state' && key !== 'killSwitch');
  if (unknown.length)
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, `unknown hubAgentIdentity field ${unknown[0]}`);
  return preflight({
    spoke,
    name,
    label: IDENTITY_LABEL,
    state: raw.state,
    killSwitch: raw.killSwitch,
  });
}

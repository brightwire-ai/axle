// Planka account -> gateway persona. personaId only lowercases and turns `_` into `-`.
// That is not enough for the hub chief-of-staff: the gateway persona is `main`, and the
// Planka user behind the hub tenant API key (chart personaKeyAliases: main -> API_KEY)
// is that same account. Boards show its username or display name (`carlos`,
// `Carlos Hub Admin`), and a mention of `@carlos` is the same person. Left unmapped,
// the name is not a persona id, so a mention never becomes a wake and a human comment
// on a card he owns fails directive validation with no reason on the audit row.

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

export const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** Planka username -> persona id (`sophia_marketing` -> `sophia-marketing`). */
export const personaId = (u) => (u ? String(u).trim().toLowerCase().replace(/_/g, '-') : '');

/** Lookup key: personaId, with the display name's spaces kept (`Carlos Hub Admin` -> `carlos hub admin`). */
export function aliasKey(raw) {
  return personaId(raw).replace(/\s+/g, ' ').trim();
}

/**
 * Hub chief-of-staff. Applied only for the hub tenant slug.
 * Keys are aliasKey forms. `carlos-hub-admin` covers a username that already used underscores.
 *
 * The seat id stays `main`. The Planka username stays `carlos` (that user's key is the hub
 * tenant key). `hub-ops` / `hub ops` are the chat handle and the display name people see.
 * The `carlos*` keys stay until the alias window closes, so old card mentions and history
 * still wake `main`. A Mattermost username has no alias object of its own.
 */
export const HUB_CHIEF_ALIASES = Object.freeze({
  carlos: 'main',
  'carlos-admin': 'main',
  'carlos hub admin': 'main',
  'carlos-hub-admin': 'main',
  'hub-ops': 'main',
  'hub ops': 'main',
});

/**
 * Spoke front door during the same window. Applied to every slug that is not the hub.
 * `antonio-admin` is the Mattermost username (and the Antonio-Admin display name) on the
 * spokes that still use it. The agent id on those spokes is `main`. Left unmapped, the
 * token matches an agent id and a board mention wakes a seat that does not exist.
 * The hub map does not include these keys.
 */
export const SPOKE_FRONT_DOOR_ALIASES = Object.freeze({
  'antonio-admin': 'main',
  'antonio admin': 'main',
});

const MARKUP_RE = /@\[([^\]\n]{1,80})\]\(([^)\s]{1,40})\)/g;
const PLAIN_RE = /(^|[^\w@])@([A-Za-z0-9][A-Za-z0-9_.-]{0,60})/g;

export function normalizeAliasMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = aliasKey(k);
    const id = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (!key || !AGENT_ID_RE.test(id)) continue;
    out[key] = id;
    const dashed = key.replace(/ /g, '-');
    if (dashed !== key) out[dashed] = id;
  }
  return out;
}

/** SWEEP_PERSONA_ALIASES: {"<slug>": {"<planka name>": "<persona id>"}}. Empty is none. */
export function parsePersonaAliases(raw) {
  if (!raw) return {};
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    throw new Error(`SWEEP_PERSONA_ALIASES: ${err.message}`);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('SWEEP_PERSONA_ALIASES must be a JSON object keyed by tenant slug');
  const out = {};
  for (const [slug, map] of Object.entries(obj)) {
    if (!SLUG_RE.test(slug))
      throw new Error(`SWEEP_PERSONA_ALIASES: bad slug ${JSON.stringify(slug)}`);
    out[slug] = normalizeAliasMap(map);
  }
  return out;
}

/**
 * Alias map for one sweep tenant. The hub slug gets the chief-of-staff names.
 * Every other slug gets the spoke front-door names (`antonio-admin` -> `main`).
 * SWEEP_PERSONA_ALIASES overrides those keys and adds more.
 */
export function aliasesForTenant(slug, { configured = {}, hubSlug = 'hub' } = {}) {
  const base =
    slug === hubSlug
      ? normalizeAliasMap(HUB_CHIEF_ALIASES)
      : normalizeAliasMap(SPOKE_FRONT_DOOR_ALIASES);
  return { ...base, ...(configured[slug] || {}) };
}

/** Per-slug maps for the sweep and the fast path. The hub slug is included even when it is not a sweep tenant. */
export function personaAliasMaps(slugs, { configured = {}, hubSlug = 'hub' } = {}) {
  const out = {};
  for (const slug of new Set([...(slugs || []), hubSlug].filter(Boolean))) {
    out[slug] = aliasesForTenant(slug, { configured, hubSlug });
  }
  return out;
}

/** Persona id for a Planka username or display name, or '' when it is not a persona id. */
export function resolvePersona(raw, aliases = {}) {
  const key = aliasKey(raw);
  if (!key) return '';
  const mapped = aliases[key] || aliases[key.replace(/ /g, '-')];
  if (mapped && AGENT_ID_RE.test(mapped)) return mapped;
  return AGENT_ID_RE.test(key) ? key : '';
}

/**
 * Mentions in a comment: Planka markup `@[Name](userId)` and plain `@username`.
 * `id` is the persona id when the name resolves; otherwise ''.
 */
export function mentionRefs(text, aliases = {}) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const name = String(raw || '')
      .replace(/[.:,;!?]+$/, '')
      .trim();
    const id = resolvePersona(name, aliases);
    const token = id || aliasKey(name);
    if (!token || seen.has(token)) return;
    seen.add(token);
    out.push({ raw: name, id });
  };
  for (const m of String(text || '').matchAll(MARKUP_RE)) push(m[1]);
  for (const m of String(text || '').matchAll(PLAIN_RE)) push(m[2]);
  return out;
}

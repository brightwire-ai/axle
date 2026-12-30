// Spoke hub registration (docs/plan/spoke-onboard-class-b.md).
// hubRegistration.enabled false leaves the hub values document unchanged.
// A document that names a business MCP server, a custom policy set, or a
// forbidden key is rejected. The allowlist matches schemas/hub-registration.v1.json.

import { matchesAny } from './globs.js';

const SERVERS = new Set(['image-gen', 'planka', 'serpapi', 'youtube']);
const CLIENTS = new Set(['control-api', 'docs', 'mattermost', 'open-webui', 'planka', 'pulse']);
const ROOT_KEYS = new Set([
  'agents',
  'contentRepos',
  'displayName',
  'gateway',
  'pack',
  'profile',
  'realm',
  'slug',
]);
const AGENT_KEYS = new Set(['id', 'model', 'role', 'skills', 'tools']);
const TOOL_KEYS = new Set(['allow', 'deny']);
const MODEL_KEYS = new Set(['primary', 'fallbacks']);
const FORBIDDEN = new Set([
  'actorPassthrough',
  'admission',
  'env',
  'gsaEmail',
  'guardExceptions',
  'network',
  'orgDomains',
  'platformSecrets',
  'secretName',
  'secrets',
  'sitePublish',
  'tenantPolicy',
]);
const CONTENT_OPS = new Set(['append-line', 'fetch', 'replace', 'write']);
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const POLICY_SET = 'default';
const RESERVED = new Set(['hub']);

export const HUB_REGISTRATION_SERVERS = SERVERS;

function fail(message) {
  const err = new Error(message);
  err.status = 422;
  err.details = { code: 'hub_registration' };
  return err;
}

function forbidden(obj, where) {
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) forbidden(obj[i], `${where}[${i}]`);
    return;
  }
  if (!obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN.has(key))
      throw fail(`${where}: key ${key} is not allowed on a spoke registration`);
    forbidden(obj[key], `${where}.${key}`);
  }
}

export function validateRegistration(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    throw fail('registration must be a mapping');
  forbidden(doc, 'registration');
  for (const key of Object.keys(doc)) {
    if (!ROOT_KEYS.has(key)) throw fail(`registration: unknown key ${key}`);
  }
  if (typeof doc.slug !== 'string' || !SLUG_RE.test(doc.slug) || RESERVED.has(doc.slug)) {
    throw fail('registration.slug must be a tenant slug');
  }
  const gateway = doc.gateway;
  if (gateway != null) {
    if (gateway.policySet !== POLICY_SET) {
      throw fail(`registration.gateway.policySet must be ${POLICY_SET}`);
    }
    const servers = gateway.servers;
    if (!Array.isArray(servers) || servers.length === 0) {
      throw fail('registration.gateway.servers must name a server');
    }
    for (const server of servers) {
      if (!SERVERS.has(server)) {
        throw fail(`registration.gateway.servers: ${server} is not on the non-business allowlist`);
      }
    }
    for (const persona of gateway.personas || []) {
      if (typeof persona !== 'string' || !PERSONA_RE.test(persona)) {
        throw fail(`registration.gateway.personas: ${persona} is not a persona id`);
      }
    }
  }
  const clients = doc.realm?.clients || [];
  for (const client of clients) {
    if (!CLIENTS.has(client?.clientId)) {
      throw fail(`registration.realm.clients: ${client?.clientId} is not on the client allowlist`);
    }
  }
  for (const entry of doc.contentRepos || []) {
    for (const op of entry.ops || []) {
      if (!CONTENT_OPS.has(op))
        throw fail(`registration.contentRepos.ops: ${op} is outside the allowlist`);
    }
    if (entry.wikiReviewer !== undefined) {
      if (typeof entry.wikiReviewer !== 'string' || !PERSONA_RE.test(entry.wikiReviewer)) {
        throw fail(
          `registration.contentRepos.wikiReviewer: ${entry.wikiReviewer} is not a persona id`,
        );
      }
      const paths = Array.isArray(entry.paths)
        ? entry.paths.filter((p) => typeof p === 'string' && p)
        : [];
      const allowsWiki =
        paths.some((p) => p === 'wiki/**' || p.startsWith('wiki/')) ||
        matchesAny('wiki/index.md', paths);
      if (!allowsWiki) {
        throw fail('registration.contentRepos.wikiReviewer requires paths to allow wiki/**');
      }
    }
  }
  if (
    doc.profile != null &&
    (typeof doc.profile !== 'string' || !SPOKE_PROFILES.has(doc.profile))
  ) {
    throw fail('registration.profile must be a spoke profile');
  }
  if (
    doc.pack != null &&
    typeof doc.pack === 'object' &&
    !Array.isArray(doc.pack) &&
    doc.pack.version != null
  ) {
    if (typeof doc.pack.version !== 'string' || !SPOKE_PACK_VERSION.test(doc.pack.version)) {
      throw fail('registration.pack.version must be a semantic version');
    }
  }
  if (doc.agents != null) {
    validateAgents(doc.agents);
  }
}

function isStringList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0);
}

const SPOKE_PROFILES = new Set(['lite', 'standard', 'regulated']);
const SPOKE_PACK_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/;
const SPOKE_MODEL_REF = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function validateAgents(agents) {
  if (!Array.isArray(agents) || agents.length === 0) {
    throw fail('registration.agents must be a non-empty list');
  }
  const seen = new Set();
  for (const agent of agents) {
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) {
      throw fail('registration.agents entries must be mappings');
    }
    for (const key of Object.keys(agent)) {
      if (!AGENT_KEYS.has(key)) throw fail(`registration.agents: unknown key ${key}`);
    }
    if (typeof agent.id !== 'string' || !PERSONA_RE.test(agent.id)) {
      throw fail(`registration.agents.id: ${agent.id} is not a persona id`);
    }
    if (seen.has(agent.id)) {
      throw fail(`registration.agents: duplicate id ${agent.id}`);
    }
    seen.add(agent.id);
    if (typeof agent.role !== 'string' || !agent.role.trim() || agent.role.length > 120) {
      throw fail('registration.agents.role must be a short string');
    }
    if (agent.tools != null) {
      if (Array.isArray(agent.tools)) {
        if (!isStringList(agent.tools)) {
          throw fail('registration.agents.tools must be a list of strings');
        }
      } else if (typeof agent.tools === 'object') {
        for (const key of Object.keys(agent.tools)) {
          if (!TOOL_KEYS.has(key)) {
            throw fail(`registration.agents.tools: unknown key ${key}`);
          }
        }
        for (const key of ['allow', 'deny']) {
          if (Object.hasOwn(agent.tools, key) && !isStringList(agent.tools[key])) {
            throw fail(`registration.agents.tools.${key} must be a list of strings`);
          }
        }
      } else {
        throw fail('registration.agents.tools must be a list or mapping');
      }
    }
    if (agent.model != null) {
      if (typeof agent.model === 'string') {
        if (!agent.model.trim()) {
          throw fail('registration.agents.model must be non-empty');
        }
        if (!SPOKE_MODEL_REF.test(agent.model)) {
          throw fail('registration.agents.model must be a provider/model reference');
        }
      } else if (typeof agent.model === 'object' && !Array.isArray(agent.model)) {
        if (typeof agent.model.primary !== 'string' || !agent.model.primary.trim()) {
          throw fail('registration.agents.model.primary must be a string');
        }
        if (!SPOKE_MODEL_REF.test(agent.model.primary)) {
          throw fail('registration.agents.model.primary must be a provider/model reference');
        }
        for (const key of Object.keys(agent.model)) {
          if (!MODEL_KEYS.has(key)) {
            throw fail(`registration.agents.model: unknown key ${key}`);
          }
        }
        if (Object.hasOwn(agent.model, 'fallbacks') && !isStringList(agent.model.fallbacks)) {
          throw fail('registration.agents.model.fallbacks must be a list of strings');
        }
        if (
          Object.hasOwn(agent.model, 'fallbacks') &&
          isStringList(agent.model.fallbacks) &&
          agent.model.fallbacks.some((item) => !SPOKE_MODEL_REF.test(item))
        ) {
          throw fail('registration.agents.model.fallbacks must be provider/model references');
        }
      } else {
        throw fail('registration.agents.model must be a string or mapping');
      }
    }
    if (agent.skills != null && !isStringList(agent.skills)) {
      throw fail('registration.agents.skills must be a list of strings');
    }
  }
}

/**
 * Map a hub registration's declared core agent roster to the spoke chart's `pack.roster` shape.
 * Returns `[]` when the registration omits `agents`, keeping existing spokes unchanged.
 */
export function rosterFromRegistration(doc) {
  if (doc?.agents == null) return [];
  validateAgents(doc.agents);
  return doc.agents.map((agent) => {
    const entry = { id: agent.id, role: agent.role };
    if (agent.tools != null) entry.tools = structuredClone(agent.tools);
    if (agent.model != null) entry.model = structuredClone(agent.model);
    if (agent.skills != null) entry.skills = structuredClone(agent.skills);
    return entry;
  });
}

function rosterSlugs(doc) {
  const list = doc?.controlApi?.tenants;
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && typeof item === 'object').map((item) => item.slug);
}

function safeHttpsOrigin(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('https://')) return '';
  const cleaned = trimmed.replace(/\/\*+$/, '');
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return '';
    return u.origin;
  } catch {
    return '';
  }
}

/**
 * Derive spoke Pulse metadata from a registration's `realm.clients`.
 * When `realm.clients` lists a `pulse` client with an https origin, returns `{ pulseUrl, pulseEnabled: true }`.
 * When `realm.clients` is present without a `pulse` client, returns `{ pulseEnabled: false }`.
 */
export function extractPulseRegistration(doc) {
  const clients = doc?.realm?.clients;
  if (!Array.isArray(clients)) return {};
  const pulse = clients.find((c) => c && c.clientId === 'pulse');
  if (!pulse) return { pulseEnabled: false };
  const candidates = [
    ...(Array.isArray(pulse.webOrigins) ? pulse.webOrigins : []),
    ...(Array.isArray(pulse.redirectUris) ? pulse.redirectUris : []),
  ];
  for (const raw of candidates) {
    const origin = safeHttpsOrigin(raw);
    if (origin) return { pulseUrl: origin, pulseEnabled: true };
  }
  return { pulseEnabled: false };
}

/** Copy of doc with registrations applied. Rejects collisions and invalid documents. */
export function applyRegistrations(doc, docs) {
  const out = structuredClone(doc || {});
  const ordered = [...docs].sort((a, b) =>
    String(a?.slug || '').localeCompare(String(b?.slug || '')),
  );
  for (const reg of ordered) {
    validateRegistration(reg);
    const slug = reg.slug;
    if (rosterSlugs(out).includes(slug)) throw fail(`controlApi.tenants already lists ${slug}`);
    if (out.governedGateway?.tenants?.[slug]) {
      throw fail(`governedGateway.tenants.${slug} is already set`);
    }
    out.controlApi = out.controlApi || {};
    out.controlApi.tenants = Array.isArray(out.controlApi.tenants) ? out.controlApi.tenants : [];
    const row = { slug };
    if (reg.displayName != null) row.displayName = reg.displayName;
    if (reg.profile != null) row.profile = reg.profile;
    if (reg.pack?.name != null) row.packName = reg.pack.name;
    if (reg.pack?.version != null) row.packVersion = reg.pack.version;
    if (reg.agents != null) row.agents = structuredClone(reg.agents);
    const pulseMeta = extractPulseRegistration(reg);
    if (pulseMeta.pulseUrl) row.pulseUrl = pulseMeta.pulseUrl;
    if (typeof pulseMeta.pulseEnabled === 'boolean') row.pulseEnabled = pulseMeta.pulseEnabled;
    out.controlApi.tenants.push(row);
    if (reg.gateway) {
      out.governedGateway = out.governedGateway || {};
      out.governedGateway.tenants = out.governedGateway.tenants || {};
      const block = {};
      for (const key of ['policySet', 'servers', 'personas', 'rateLimitPerMinute']) {
        if (reg.gateway[key] != null) block[key] = structuredClone(reg.gateway[key]);
      }
      if (block.personas == null && Array.isArray(reg.agents)) {
        block.personas = reg.agents.map((agent) => agent.id);
      }
      out.governedGateway.tenants[slug] = block;
      out.mcp = out.mcp || {};
      out.mcp.servers = out.mcp.servers || {};
      for (const name of reg.gateway.servers || []) {
        const server = out.mcp.servers[name];
        if (server?.enabled !== true) {
          throw fail(`mcp.servers.${name} is not an enabled server`);
        }
        const tenants = Array.isArray(server.tenants) ? server.tenants : [];
        if (tenants.includes(slug)) throw fail(`mcp.servers.${name}.tenants already lists ${slug}`);
        server.tenants = [...tenants, slug];
      }
    }
    if (reg.realm) {
      const realms = (out.keycloak?.realmBootstrap?.tenantRealms ?? []).slice();
      const realm = { slug };
      for (const key of ['displayName', 'groupMembers', 'identityProviders', 'clients']) {
        if (reg.realm[key] != null) realm[key] = structuredClone(reg.realm[key]);
      }
      out.keycloak = out.keycloak || {};
      out.keycloak.realmBootstrap = out.keycloak.realmBootstrap || {};
      out.keycloak.realmBootstrap.tenantRealms = [...realms, realm];
    }
    if (reg.contentRepos) {
      out.runners = out.runners || {};
      out.runners.tenantContentRepos = {
        ...(out.runners.tenantContentRepos || {}),
        [slug]: structuredClone(reg.contentRepos),
      };
    }
  }
  return out;
}

export function registrationEnabled(doc) {
  return doc?.hubRegistration?.enabled === true;
}

// Process-wide model catalog for sessions.list.
//
// OpenClaw's session-row projection refreshes its catalog on the list path and,
// while that refresh is running, sessions.list awaits it (yieldForCatalog). A
// catalog whose row policy cannot be compared also invalidates every resident
// row, so the next list rebuilds again. This module builds once, shares that
// build across callers, and serves the last good catalog while a replacement
// loads.

export const SESSION_LIST_CATALOG_TTL_MS = 5 * 60 * 1000;

function readConfig(read) {
  try {
    const config = typeof read === 'function' ? read() : read;
    return config && typeof config === 'object' ? config : {};
  } catch {
    return {};
  }
}

function modelId(model) {
  if (typeof model === 'string') return model;
  if (!model || typeof model !== 'object') return '';
  return String(model.id ?? model.name ?? '');
}

/** Identity of configured providers and agent model refs. Secrets are omitted. */
export function modelProviderConfigFingerprint(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const providers = cfg.models?.providers;
  const providerParts = [];
  if (providers && typeof providers === 'object') {
    for (const id of Object.keys(providers).sort()) {
      const provider = providers[id] ?? {};
      const models = Array.isArray(provider.models) ? provider.models.map(modelId).sort() : [];
      providerParts.push(
        `${id}|${provider.baseUrl ?? ''}|${provider.api ?? ''}|${models.join(',')}`,
      );
    }
  }
  const defaults = cfg.agents?.defaults?.model;
  const primary = typeof defaults === 'string' ? defaults : String(defaults?.primary ?? '');
  const agents = Array.isArray(cfg.agents?.list)
    ? cfg.agents.list
        .map((agent) => {
          const model = agent?.model;
          const ref = typeof model === 'string' ? model : String(model?.primary ?? '');
          return `${agent?.id ?? ''}:${ref}`;
        })
        .sort()
    : [];
  return `${providerParts.join(';')}#${primary}#${agents.join(';')}`;
}

function catalogEntries(catalog) {
  if (Array.isArray(catalog)) return catalog;
  if (catalog && typeof catalog === 'object' && Array.isArray(catalog.entries))
    return catalog.entries;
  return null;
}

/** Stable provider/model identity for one agent's catalog. Missing catalogs share one token. */
export function catalogModelFingerprint(catalog) {
  const entries = catalogEntries(catalog);
  if (!entries) return 'none';
  return entries
    .map((entry) => `${entry?.provider ?? ''}/${entry?.id ?? entry?.model ?? entry?.name ?? ''}`)
    .sort()
    .join('\n');
}

/**
 * Agents whose model identity changed.
 * Returns undefined only when either side is not a catalog map (first adoption).
 * An empty Set means the projection must not invalidate resident rows.
 */
export function changedModelAgents(previous, next) {
  if (!(previous instanceof Map) || !(next instanceof Map)) return undefined;
  const changed = new Set();
  const ids = new Set([...previous.keys(), ...next.keys()]);
  for (const agentId of ids) {
    if (
      catalogModelFingerprint(previous.get(agentId)) !== catalogModelFingerprint(next.get(agentId))
    ) {
      changed.add(agentId);
    }
  }
  return changed;
}

/**
 * Heartbeat and status probes are sessions.list with limit 1 and no search or
 * transcript decoration. They must not start a catalog rebuild.
 */
export function sessionListSkipsCatalogRebuild(params) {
  if (!params || typeof params !== 'object') return false;
  if (params.limit !== 1) return false;
  if (typeof params.search === 'string' && params.search.trim()) return false;
  if (params.includeDerivedTitles || params.includeLastMessage || params.includeActivitySummary)
    return false;
  return true;
}

export function createSessionListCatalogCache(options = {}) {
  const ttlMs = options.ttlMs ?? SESSION_LIST_CATALOG_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((fn) => setImmediate(fn));
  let loader = options.load ?? (async () => undefined);
  let cache;
  let storedFingerprint = '';
  let builtAt = 0;
  let generation = 0;
  let adoptedGeneration = 0;
  let builds = 0;
  let pending = null;

  function start(fingerprint, defer) {
    if (pending) return pending;
    let settled;
    const work = new Promise((resolve, reject) => {
      settled = { resolve, reject };
    });
    const finish = () => {
      if (pending === work) pending = null;
    };
    const run = () => {
      builds += 1;
      Promise.resolve()
        .then(() => loader())
        .then((next) => {
          cache = next;
          storedFingerprint = fingerprint;
          builtAt = now();
          generation += 1;
          finish();
          settled.resolve(next);
        })
        .catch((error) => {
          finish();
          settled.reject(error);
        });
    };
    pending = work;
    if (defer) schedule(run);
    else run();
    work.catch(() => {});
    return work;
  }

  return {
    setLoader(next) {
      if (typeof next === 'function') loader = next;
    },
    get builds() {
      return builds;
    },
    get pending() {
      return pending !== null;
    },
    get generation() {
      return generation;
    },
    current() {
      return cache;
    },
    flush() {
      return pending ?? Promise.resolve(cache);
    },
    shouldRefresh() {
      if (cache === undefined) return false;
      if (pending) return false;
      if (generation !== adoptedGeneration) return true;
      return now() - builtAt >= ttlMs;
    },
    async load(read) {
      const fingerprint = modelProviderConfigFingerprint(readConfig(read));
      if (cache === undefined) {
        const next = await start(fingerprint, false);
        adoptedGeneration = generation;
        return next;
      }
      const configChanged = fingerprint !== storedFingerprint;
      const expired = now() - builtAt >= ttlMs;
      const unadopted = generation !== adoptedGeneration;
      if (!configChanged && !expired && !unadopted) return cache;
      if (pending) return cache;
      if (unadopted && !configChanged && !expired) {
        adoptedGeneration = generation;
        return cache;
      }
      start(fingerprint, true);
      return cache;
    },
  };
}

const singletonHolder = { cache: createSessionListCatalogCache() };

/** Test hook. Production has one cache for the process. */
export function resetSessionListCatalogForTests() {
  singletonHolder.cache = createSessionListCatalogCache();
}

export function sessionListCatalogDue() {
  return singletonHolder.cache.shouldRefresh();
}

export function loadSessionListModelCatalog(load, read) {
  singletonHolder.cache.setLoader(load);
  return singletonHolder.cache.load(read);
}

export function sessionListCatalogForTests() {
  return singletonHolder.cache;
}

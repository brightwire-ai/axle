// F5 package mirrors. Off, npm and pip keep their default registries.
// On, a package-registry host that is not one of the configured mirrors is
// refused. The chart points the clients at those mirrors in the Job env.
// Classification matches charts/axle-hub/templates/_helpers.tpl
// (axle-hub.runnerPackageMirrorEnv). A host is a mirror only as an exact name.

export function normalizeMirrorHost(host) {
  return String(host || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
}

/** npm, yarn, pypi, or python-files. Empty when the host is not a package registry. */
export function mirrorClass(host) {
  const name = normalizeMirrorHost(host);
  if (!name) return '';
  if (name.includes('yarn')) return 'yarn';
  if (name.includes('pythonhosted')) return 'python-files';
  if (name === 'pypi.org' || name.endsWith('.pypi.org') || name.startsWith('pypi.')) return 'pypi';
  if (name.includes('npm')) return 'npm';
  return '';
}

export function parseMirrorList(raw) {
  const parts = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return parts.map(normalizeMirrorHost).filter(Boolean);
}

export function mirrorListed(host, mirrors) {
  const name = normalizeMirrorHost(host);
  if (!name) return false;
  return parseMirrorList(mirrors).includes(name);
}

/**
 * `enabled` false keeps today's behavior.
 * `enabled` true denies a package-registry host that is not a configured mirror.
 * A source host such as github.com is not a package registry.
 */
export function mirrorBypassDecision(host, { enabled = false, mirrors = [] } = {}) {
  const name = normalizeMirrorHost(host);
  if (enabled !== true) return { deny: false, reason: 'flag-off', host: name };
  if (!name) return { deny: false, reason: 'not-package', host: name };
  if (mirrorListed(name, mirrors)) return { deny: false, reason: 'mirror', host: name };
  if (!mirrorClass(name)) return { deny: false, reason: 'not-package', host: name };
  return { deny: true, reason: 'off-mirror', host: name };
}

const REGISTRY_ENV = [
  'NPM_CONFIG_REGISTRY',
  'npm_config_registry',
  'YARN_REGISTRY',
  'YARN_NPM_REGISTRY_SERVER',
  'PIP_INDEX_URL',
  'PIP_EXTRA_INDEX_URL',
  'UV_DEFAULT_INDEX',
  'UV_INDEX_URL',
];

export function hostOfRegistry(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const withScheme = raw.includes('://') ? raw : `https://${raw}`;
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function registryUrls(env) {
  const urls = [];
  for (const key of REGISTRY_ENV) {
    const value = env?.[key];
    if (!value) continue;
    for (const part of String(value).split(/\s+/)) {
      if (part) urls.push(part);
    }
  }
  return urls;
}

export function packageMirrorPolicyFromEnv(env = process.env) {
  const enabled = env?.RUNNER_PACKAGE_MIRROR_ONLY === 'true';
  return {
    enabled,
    mirrors: enabled ? parseMirrorList(env?.RUNNER_PACKAGE_MIRRORS) : [],
  };
}

/**
 * Flag off returns. Flag on throws when a registry env URL is not a configured
 * mirror. The thrown error carries `code` `mirror-bypass` and the count.
 */
export function assertPackageMirrors(env, policy = packageMirrorPolicyFromEnv(env)) {
  if (policy?.enabled !== true) return { denied: 0 };
  let denied = 0;
  for (const url of registryUrls(env)) {
    const decision = mirrorBypassDecision(hostOfRegistry(url), policy);
    if (!decision.deny) continue;
    denied += 1;
    const err = new Error(
      `package mirror bypass denied: ${decision.host} is not a configured mirror`,
    );
    err.code = 'mirror-bypass';
    err.mirrorBypassDenied = denied;
    throw err;
  }
  return { denied: 0 };
}

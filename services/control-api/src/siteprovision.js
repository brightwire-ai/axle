// Website provisioning by request (Pulse Website review plan WR17; PRD section 6 S1, S7): `module-optin` with
// `payload.module: "site"` replaces the manual steps of docs/runbooks/site-module.md section 2.
//
// What an approved request does (each step idempotent, recorded on `request.application`, mode `site-provision`):
//   1. cookie secret tenant--<slug>--SITE_OAUTH2_COOKIE_SECRET through the allowlisted provision path (secrets.js):
//      generated once (32 random bytes, URL-safe base64, the alphabet oauth2-proxy decodes), a no-op when it exists;
//      the value is never read, logged or audited here;
//   2. ONE fleet PR (branch request/<slug>/<id>): the spoke `modules.yaml` site entry, and in hub/values.yaml the realm
//      client `site`, `runners.tenantContentRepos.<slug>` (default <org>/<slug>-content),
//      `runners.allowedRepos` plus a `runners.repoPolicies` entry copied from runners.hubPolicyDefaults, and
//      `controlApi.sitePublish.<slug>` with the verified requesting tenant human as first publisher and the `pulse`
//      block (plan 2.3). The request is refused at creation when it carries no verified tenant human;
//   3. a tenant runner brief (edit task, site/** only) that seeds site/site.yaml and site/redirects.yaml from
//      docs/templates/site (text only; the builder supplies the "coming soon" homepage), and a content-repo PR with the
//      site steps of .github/workflows/publish.yml (the Brightwire site check, embedded) and .github/CODEOWNERS,
//      committed through the GitHub App (the App-token workflow push: the runner's scoped token cannot write
//      .github/workflows). The Control API merges that PR itself once its checks are green and every file is still
//      the set it generated;
//   4. the request poll (requests.js poll -> SiteProvisioner.poll) follows the fleet PR, the seed and CI PRs, then Argo
//      Application spoke-<slug>-site (Synced, Healthy, last operation incl. the PostSync verify hook Succeeded) and
//      marks the request `applied` with the dev, prod and Pulse URLs; failures land on the request (needs-human).
// `payload.domains` (S7): on gcp phase 2, validated then refused with "domains: phase 2" (the certificate is a Terraform
// needs-apply). On azure (plan unit A4) cert-manager issues the certificate from the Gateway listener, so the request
// is accepted: at approval the customer's DNS must already point at the edge (www CNAME to the AGC frontend FQDN, or
// A to the NGF address; customDomainDnsGaps), and the same fleet PR adds the hostnames to the platform values
// `edge.siteCustomDomains` (one listener + HTTP-01 certificate each) and to the site module's `site.prod.domains`.

import { createHash } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillObjectUrl, parseObjectUrl } from './cloud/objects/url.js';
import { HttpError } from './http.js';
import { HUB_POLICY_DEFAULTS } from './hub-policy-defaults.js';
import { log } from './log.js';
import { landPullRequest } from './merge-queue.js';
import { CLOCK_SKEW_SECONDS, JwksCache, looksLikeJwt, verifyJwsSignature } from './oidc.js';
import { validateTenantRunnerInput } from './runners.js';

export const SITE_MODULE = 'site';
export const COOKIE_SECRET_KEY = 'SITE_OAUTH2_COOKIE_SECRET';
export const SITE_OPTIN_KEYS = Object.freeze([
  'module',
  'enabled',
  'title',
  'description',
  'domains',
  'idToken',
  'cardUrl',
]);
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}$/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const SUB_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * docs/templates/site, the text files a new site is seeded with (test/siteprovision.test.js pins these to the repo
 * files byte for byte). The template README is for humans and is not copied.
 */
export const SITE_TEMPLATE = Object.freeze({
  'site.yaml': 'title: "Your organization"\ndescription: "Coming soon."\n',
  'redirects.yaml': '[]\n',
});

export const isSiteOptin = (kindOrRequest, payload) => {
  if (kindOrRequest && typeof kindOrRequest === 'object')
    return kindOrRequest.kind === 'module-optin' && kindOrRequest.payload?.module === SITE_MODULE;
  return kindOrRequest === 'module-optin' && payload?.module === SITE_MODULE;
};

/**
 * Request validation for `module-optin site` (requests.js validateRequestInput). Returns the payload unchanged.
 * `cloudProvider` decides `domains`: refused as phase 2 on gcp, accepted on azure (plan unit A4).
 */
export function validateSiteOptinPayload(payload, { cloudProvider = 'gcp' } = {}) {
  const extra = Object.keys(payload).filter((k) => !SITE_OPTIN_KEYS.includes(k));
  if (extra.length)
    throw new HttpError(
      400,
      `module-optin site payload has unknown keys: ${extra.join(', ')} (the first publisher comes from the verified requester, never from the payload)`,
    );
  if (payload.enabled !== undefined && payload.enabled !== true)
    throw new HttpError(
      400,
      'module-optin site provisions the website; turning it off is a fleet change, not this request',
    );
  for (const k of ['title', 'description']) {
    if (
      payload[k] !== undefined &&
      (typeof payload[k] !== 'string' ||
        !payload[k].trim() ||
        payload[k].length > 120 ||
        /[\n\r]/.test(payload[k]))
    )
      throw new HttpError(
        400,
        `module-optin site payload.${k} must be a one-line string (<= 120 chars)`,
      );
  }
  if (
    payload.cardUrl !== undefined &&
    (typeof payload.cardUrl !== 'string' || payload.cardUrl.length > 500)
  )
    throw new HttpError(400, 'module-optin site payload.cardUrl must be a string (<= 500 chars)');
  if (payload.idToken !== undefined && !looksLikeJwt(payload.idToken))
    throw new HttpError(
      400,
      "module-optin site payload.idToken must be a compact JWT (the signed-in user's tenant-realm ID token)",
    );
  if (payload.domains !== undefined) {
    if (
      !Array.isArray(payload.domains) ||
      !payload.domains.length ||
      payload.domains.length > 4 ||
      !payload.domains.every((d) => typeof d === 'string' && HOST_RE.test(d))
    ) {
      throw new HttpError(
        400,
        'module-optin site payload.domains must be 1-4 lower-case hostnames (apex and www)',
      );
    }
    if (new Set(payload.domains).size !== payload.domains.length)
      throw new HttpError(400, 'module-optin site payload.domains lists a hostname twice');
    if (cloudProvider === 'azure') return payload;
    // S7 phase 2: the custom-domain certificate is a Terraform needs-apply (runbook section 8); the fleet change alone
    // would move SITE_URL and the canonical host before the certificate is ACTIVE. Refused, with the reason.
    throw new HttpError(
      422,
      'domains: phase 2. A custom domain needs the edge certificate (Terraform site_custom_domains, a needs-apply) and customer DNS before the fleet change; file module-optin site without domains, then follow docs/runbooks/site-module.md section 8',
    );
  }
  return payload;
}

// ---------------------------------------------------------------------------------------------------------------
// Line-level YAML helpers (fleet files keep their comments and layout; the parser is only for reading).

const indentOf = (line) => line.match(/^ */)[0].length;
const isContent = (line) => line.trim() !== '' && !line.trim().startsWith('#');

/** Index of the first content line at `indent` whose key is `key`, searching lines (from, to). -1 when absent. */
function findKey(lines, key, indent, from = 0, to = lines.length) {
  const re = new RegExp(`^ {${indent}}${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\s|$)`);
  for (let i = from; i < to; i++) {
    if (!isContent(lines[i])) continue;
    const ind = indentOf(lines[i]);
    if (ind < indent) return -1;
    if (ind === indent && re.test(lines[i])) return i;
  }
  return -1;
}

/**
 * End of the block that starts at line `start` (a key or list item at `indent`): the index just after its last content
 * line deeper than `indent` (or list items of the same key at `indent` when `listAtSameIndent`). Trailing comments and
 * blank lines stay with whatever follows.
 */
function blockEnd(lines, start, indent) {
  let last = start;
  for (let i = start + 1; i < lines.length; i++) {
    if (!isContent(lines[i])) continue;
    if (indentOf(lines[i]) <= indent) break;
    last = i;
  }
  return last + 1;
}

/** Top-level key block [start, end) or null. */
function topBlock(lines, key) {
  const start = findKey(lines, key, 0);
  if (start < 0) return null;
  return { start, end: blockEnd(lines, start, 0) };
}

/** Child key block of a parent block at `indent` or null. */
function childBlock(lines, parent, key, indent) {
  const start = findKey(lines, key, indent, parent.start + 1, parent.end);
  if (start < 0) return null;
  return { start, end: blockEnd(lines, start, indent) };
}

// ---------------------------------------------------------------------------------------------------------------
// Facts the edits need, read from the fleet files on main.

const unquote = (v) =>
  String(v || '')
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^["']|["']$/g, '');

/** The scalar of `key` at `indent` inside `block` ('' when absent). */
function scalarIn(lines, block, key, indent) {
  if (!block) return '';
  const at = findKey(lines, key, indent, block.start + 1, block.end);
  return at < 0 ? '' : unquote(lines[at].slice(lines[at].indexOf(':') + 1));
}

/** The realm item of `slug` under keycloak.realmBootstrap.tenantRealms: { tr, item } (item null when absent). */
function realmItem(lines, slug) {
  const kc = topBlock(lines, 'keycloak');
  const rb = kc && childBlock(lines, kc, 'realmBootstrap', 2);
  const tr = rb && childBlock(lines, rb, 'tenantRealms', 4);
  if (!tr) return { tr: null, item: null };
  for (let i = tr.start + 1; i < tr.end; i++) {
    if (new RegExp(`^ {6}- slug: ${slug}\\s*(#.*)?$`).test(lines[i]))
      return { tr, item: { start: i, end: blockEnd(lines, i, 6) } };
  }
  return { tr, item: null };
}

/**
 * hub/values.yaml -> { domain, keycloakHost, projectId, realm: {displayName, hasSite} | null, contentRepo, sitePublishConfigured }.
 * Read line by line (the file carries multi-line flow lists the miniyaml subset refuses).
 */
export function readHubFacts(hubText, slug) {
  const lines = String(hubText).split('\n');
  const domain = scalarIn(lines, { start: -1, end: lines.length }, 'domain', 0);
  const kc = topBlock(lines, 'keycloak');
  const keycloakHost = scalarIn(lines, kc, 'hostname', 2) || (domain ? `auth.${domain}` : '');
  const projectId = scalarIn(lines, topBlock(lines, 'gcp'), 'projectId', 2);
  const { item } = realmItem(lines, slug);
  let realm = null;
  if (item) {
    let hasSite = false;
    for (let i = item.start + 1; i < item.end; i++)
      if (/^ {10}- clientId: site\s*(#.*)?$/.test(lines[i])) hasSite = true;
    realm = { displayName: scalarIn(lines, item, 'displayName', 8), hasSite };
  }
  let contentRepo = null;
  const runners = topBlock(lines, 'runners');
  const repos = runners && childBlock(lines, runners, 'tenantContentRepos', 2);
  const at = repos ? findKey(lines, slug, 4, repos.start + 1, repos.end) : -1;
  if (at >= 0) {
    const inline = unquote(lines[at].slice(lines[at].indexOf(':') + 1));
    if (inline) contentRepo = { repo: inline, paths: null };
    else {
      const end = blockEnd(lines, at, 4);
      let repo = '';
      let paths = null;
      for (let i = at + 1; i < end; i++) {
        const r = /^ {6}- repo:\s*(\S+)/.exec(lines[i]);
        if (r && !repo) repo = unquote(r[1]);
        else if (r) break; // only the first entry is the content repository
        const pm = /^ {8}paths:\s*\[(.*)\]\s*(#.*)?$/.exec(lines[i]);
        if (pm && repo && !paths) paths = pm[1].split(',').map(unquote).filter(Boolean);
      }
      if (repo) contentRepo = { repo, paths };
    }
  }
  const ca = topBlock(lines, 'controlApi');
  const sp = ca && childBlock(lines, ca, 'sitePublish', 2);
  return {
    domain,
    keycloakHost,
    projectId,
    realm,
    contentRepo,
    sitePublishConfigured: Boolean(sp && findKey(lines, slug, 4, sp.start + 1, sp.end) >= 0),
  };
}

/**
 * spokes/<slug>/modules.yaml (list form) -> { names, edgeCidrs, toolsImage, docsModule }. Read line by line: module
 * values carry block scalars (CA bundles) that the miniyaml subset does not parse, and only these facts are needed.
 */
export function readModuleFacts(modulesText) {
  const lines = String(modulesText).split('\n');
  const at = findKey(lines, 'modules', 0);
  if (at >= 0 && !/^modules:\s*(\[\]|\{\})?\s*(#.*)?$/.test(lines[at]))
    throw new HttpError(422, 'modules.yaml has an unexpected modules: line');
  const mods = [];
  let cur = null;
  const edgeCidrs = [];
  let toolsImage = '';
  for (let i = at + 1; at >= 0 && i < lines.length; i++) {
    const line = lines[i];
    if (!isContent(line)) continue;
    const ind = indentOf(line);
    if (ind === 0) break;
    const item = /^ {2}- name:\s*["']?([a-z0-9-]+)["']?\s*(#.*)?$/.exec(line);
    if (item) {
      cur = { name: item[1], enabled: true };
      mods.push(cur);
      continue;
    }
    if (ind === 2 && !item)
      throw new HttpError(
        422,
        'modules.yaml is not in the list form (modules: - name: ...); edit it by hand',
      );
    if (!cur) continue;
    const en = /^ {4}enabled:\s*(true|false)\b/.exec(line);
    if (en) cur.enabled = en[1] === 'true';
    if (
      !edgeCidrs.length &&
      /^ +keycloak:\s*$/.test(line) &&
      /^ +cidrs:\s*$/.test(lines[i + 1] || '')
    ) {
      for (let j = i + 2; j < lines.length; j++) {
        const m = /^ +- ([0-9a-f.:]+\/\d{1,3})\s*(#.*)?$/.exec(lines[j]);
        if (!m) break;
        edgeCidrs.push(m[1]);
      }
    }
    if (/^ +tools:\s*$/.test(line)) {
      const m = /^ +image:\s*(\S+)\s*(#.*)?$/.exec(lines[i + 1] || '');
      if (m) toolsImage = m[1]; // the last pinned one: the newest module-tools the spoke runs
    }
  }
  return {
    names: mods.map((m) => m.name),
    edgeCidrs,
    toolsImage,
    docsModule: mods.some((m) => m.name === 'docs' && m.enabled),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Custom domains on azure (plan unit A4).

const fqdn = (h) =>
  String(h || '')
    .replace(/\.$/, '')
    .toLowerCase();

/**
 * Domains whose DNS does not reach the shared edge yet: [{domain, record}] with the record the customer must create.
 * A domain is ready when it CNAMEs to `edge.hostname` (the AGC frontend FQDN) or every address it resolves to is an
 * edge address (`edge.addresses`, the NGF IP, plus whatever the frontend FQDN resolves to: an ALIAS/flattened apex).
 * cert-manager validates these names over HTTP-01 through the Gateway, which only works once they point here.
 */
export async function customDomainDnsGaps(domains, edge = {}, resolver = dnsPromises) {
  const target = fqdn(edge.hostname);
  const edgeIps = new Set(edge.addresses || []);
  if (target) for (const ip of await resolver.resolve4(target).catch(() => [])) edgeIps.add(ip);
  if (!target && !edgeIps.size)
    throw new HttpError(
      503,
      'custom domains need the edge address on the Control API (AXLE_EDGE_HOSTNAME: AGC frontend FQDN, or AXLE_EDGE_ADDRESSES: the NGF IP)',
    );
  const gaps = [];
  for (const domain of domains) {
    const cnames = (await resolver.resolveCname(domain).catch(() => [])).map(fqdn);
    if (target && cnames.includes(target)) continue;
    const ips = await resolver.resolve4(domain).catch(() => []);
    if (ips.length && ips.every((ip) => edgeIps.has(ip))) continue;
    gaps.push({
      domain,
      record: target ? `${domain} CNAME ${target}.` : `${domain} A ${[...edgeIps][0]}`,
    });
  }
  return gaps;
}

/**
 * Platform values (fleet bootstrap/values/axle-platform.yaml): `edge.siteCustomDomains` += domains, in block-list form.
 * Line-level like the other edits; an inline non-empty flow list or a list at the key's own indent is left to a human.
 */
export function addSiteCustomDomains(platformText, domains) {
  const lines = String(platformText).replace(/\n+$/, '').split('\n');
  const edge = topBlock(lines, 'edge');
  if (!edge) throw new HttpError(422, 'platform values have no edge block (axle-platform edge.*)');
  const at = findKey(lines, 'siteCustomDomains', 2, edge.start + 1, edge.end);
  const present = new Set();
  let insertAt;
  if (at < 0) {
    lines.splice(edge.end, 0, '  siteCustomDomains:');
    insertAt = edge.end + 1;
  } else if (/^ {2}siteCustomDomains:\s*\[\s*\]\s*(#.*)?$/.test(lines[at])) {
    lines[at] = '  siteCustomDomains:';
    insertAt = at + 1;
  } else if (/^ {2}siteCustomDomains:\s*(#.*)?$/.test(lines[at])) {
    insertAt = blockEnd(lines, at, 2);
    for (let i = at + 1; i < insertAt; i++) {
      if (!isContent(lines[i])) continue;
      const m = /^ {4}- ["']?([a-z0-9.-]+)["']?\s*(#.*)?$/.exec(lines[i]);
      if (!m)
        throw new HttpError(
          422,
          'edge.siteCustomDomains is not a block list of hostnames; edit it by hand',
        );
      present.add(m[1]);
    }
  } else {
    throw new HttpError(422, 'edge.siteCustomDomains is not a block list; edit it by hand');
  }
  const add = domains.filter((d) => !present.has(d));
  lines.splice(insertAt, 0, ...add.map((d) => `    - ${d}`));
  return { text: `${lines.join('\n')}\n`, added: add };
}

// ---------------------------------------------------------------------------------------------------------------
// The fleet edits.

/** The spoke modules.yaml site entry (runbook section 2 step 4 plus the Pulse origin of plan 2.5). */
export function siteModuleEntry({
  slug,
  domain,
  projectId,
  edgeCidrs,
  toolsImage,
  serviceAccount,
  requestId,
  domains = [],
}) {
  const pulseHost = `${slug}-pulse.${domain}`;
  return [
    `  # Website (axle modules/site; docs/runbooks/site-module.md): dev site-dev.${slug}.${domain} (noindex, oauth2-proxy on`,
    `  # realm client-${slug}, client site), prod www.${slug}.${domain} (noindex placeholder until the first approved`,
    `  # site-publish). Provisioned by Control API request ${requestId.slice(0, 8)} (module-optin site).`,
    '  # serviceAccount: existing bound KSA until Terraform tenant_module_names includes site (axle needs-apply).',
    '  - name: site',
    '    enabled: true',
    '    values:',
    '      site:',
    `        bucket: ${projectId}-${slug}-docs`,
    '        brand:',
    `          bucket: ${projectId}-${slug}-dashboards`,
    '        preview:',
    '          frameAncestors:',
    `            - https://${pulseHost}`,
    '          probeOrigins:',
    `            - https://${pulseHost}`,
    // Custom domains (azure, plan unit A4): served beside the default host; the chart picks the canonical one.
    ...(domains.length
      ? ['        prod:', '          domains:', ...domains.map((d) => `            - ${d}`)]
      : []),
    '      oauth2Proxy:',
    '        whitelistDomains:',
    `          - ${pulseHost}`,
    '      serviceAccount:',
    '        create: false',
    `        name: ${serviceAccount}`,
    '      network:',
    '        keycloak:',
    '          cidrs:',
    ...edgeCidrs.map((c) => `            - ${c}`),
    '      tools:',
    `        image: ${toolsImage}`,
  ];
}

export function addSiteModule(modulesText, facts) {
  const lines = modulesText.replace(/\n+$/, '').split('\n');
  const at = findKey(lines, 'modules', 0);
  const entry = siteModuleEntry(facts);
  if (at < 0) return `${[...lines, 'modules:', ...entry].join('\n')}\n`;
  if (/^modules:\s*(\[\]|\{\})\s*(#.*)?$/.test(lines[at])) lines.splice(at, 1, 'modules:');
  const end = blockEnd(lines, at, 0);
  // List items sit at indent 2 under `modules:`; blockEnd stops at the next top-level key.
  let insertAt = end;
  for (let i = at + 1; i < lines.length; i++) {
    if (isContent(lines[i]) && indentOf(lines[i]) === 0) break;
    if (isContent(lines[i])) insertAt = i + 1;
  }
  lines.splice(Math.max(insertAt, at + 1), 0, ...entry);
  return `${lines.join('\n')}\n`;
}

/** keycloak.realmBootstrap.tenantRealms[slug].clients += site (redirect site-dev.<slug>.<domain>/oauth2/callback). */
export function addRealmClient(lines, { slug, domain, requestId }) {
  const { tr, item } = realmItem(lines, slug);
  if (!tr) throw new HttpError(422, 'hub/values.yaml has no keycloak.realmBootstrap.tenantRealms');
  if (!item)
    throw new HttpError(
      409,
      `tenant ${slug} has no realm entry in keycloak.realmBootstrap.tenantRealms (Pulse must be provisioned first)`,
    );
  const clients = childBlock(lines, item, 'clients', 8);
  if (!clients) throw new HttpError(422, `tenantRealms ${slug} has no clients list`);
  for (let i = clients.start + 1; i < clients.end; i++)
    if (/^ {10}- clientId: site\s*(#.*)?$/.test(lines[i])) return false;
  const host = `site-dev.${slug}.${domain}`;
  lines.splice(
    clients.end,
    0,
    `          # Site module (axle modules/site): oauth2-proxy gate in front of the dev target (request ${requestId.slice(0, 8)}).`,
    '          - clientId: site',
    '            redirectUris:',
    `              - https://${host}/oauth2/callback`,
    '            webOrigins:',
    `              - https://${host}`,
  );
  return true;
}

/** runners.tenantContentRepos.<slug>: <repo> when absent (string form: tenantPaths, which carry site/**, apply). */
export function addTenantContentRepo(lines, { slug, repo }) {
  const runners = topBlock(lines, 'runners');
  const repos = runners && childBlock(lines, runners, 'tenantContentRepos', 2);
  if (!repos) throw new HttpError(422, 'hub/values.yaml has no runners.tenantContentRepos');
  if (findKey(lines, slug, 4, repos.start + 1, repos.end) >= 0) return false;
  lines.splice(repos.end, 0, `    ${slug}: ${repo}`);
  return true;
}

function policyYamlLines(repo) {
  const p = HUB_POLICY_DEFAULTS;
  return [
    `    ${repo}:`,
    `      paths: [${p.paths.map((g) => JSON.stringify(g)).join(', ')}]`,
    `      ops: [${p.ops.join(', ')}]`,
    `      principals: [${p.principals.join(', ')}]`,
    `      draft: ${p.draft}`,
    `      requireSources: ${p.requireSources}`,
  ];
}

function blockListsRepo(lines, block, repo) {
  const flow = /^ {2}allowedRepos:\s*\[(.*)\]/.exec(lines[block.start]);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (flow && flow[1].split(',').map(unquote).includes(repo)) return true;
  const re = new RegExp(
    `^\\s+-\\s+["']?${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']?\\s*(#.*)?$`,
  );
  for (let i = block.start + 1; i < block.end; i++) if (re.test(lines[i])) return true;
  return false;
}

/** Append repo to runners.allowedRepos, creating the key when the file has none. */
export function addAllowedRepo(lines, repo) {
  const runners = topBlock(lines, 'runners');
  if (!runners) throw new HttpError(422, 'hub/values.yaml has no runners block');
  const allowed = childBlock(lines, runners, 'allowedRepos', 2);
  if (!allowed) {
    lines.splice(
      runners.end,
      0,
      '  # Hub personas may brief this content repo (runners.hubPolicyDefaults). Tenant paths above are unchanged.',
      '  allowedRepos:',
      `    - ${repo}`,
    );
    return true;
  }
  if (blockListsRepo(lines, allowed, repo)) return false;
  if (/^ {2}allowedRepos:\s*(\[\]|\{\})\s*(#.*)?$/.test(lines[allowed.start])) {
    lines.splice(allowed.start, 1, '  allowedRepos:', `    - ${repo}`);
    return true;
  }
  const flow = /^ {2}allowedRepos:\s*\[(.*)\]\s*(#.*)?$/.exec(lines[allowed.start]);
  if (flow) {
    const items = flow[1].split(',').map(unquote).filter(Boolean);
    if (items.includes(repo)) return false;
    items.push(repo);
    const comment = flow[2] ? ` ${flow[2]}` : '';
    lines[allowed.start] = `  allowedRepos: [${items.join(', ')}]${comment}`;
    return true;
  }
  lines.splice(allowed.end, 0, `    - ${repo}`);
  return true;
}

/**
 * Write runners.repoPolicies.<repo> from the chart hub policy shape when that key is absent.
 * Does not add readyPaths and does not change an entry a human already wrote.
 */
export function addHubRepoPolicy(lines, repo) {
  const runners = topBlock(lines, 'runners');
  if (!runners) throw new HttpError(422, 'hub/values.yaml has no runners block');
  const policies = childBlock(lines, runners, 'repoPolicies', 2);
  const entry = policyYamlLines(repo);
  if (!policies) {
    lines.splice(topBlock(lines, 'runners').end, 0, '  repoPolicies:', ...entry);
    return true;
  }
  if (findKey(lines, repo, 4, policies.start + 1, policies.end) >= 0) return false;
  if (/^ {2}repoPolicies:\s*(\{\}|\[\])\s*(#.*)?$/.test(lines[policies.start])) {
    lines.splice(policies.start, 1, '  repoPolicies:', ...entry);
    return true;
  }
  lines.splice(policies.end, 0, ...entry);
  return true;
}

/** controlApi.sitePublish.<slug> with the first publisher and the pulse block (plan 2.3); the block is created when absent. */
export function addSitePublish(lines, { slug, keycloakHost, publisher, requestId }) {
  const ca = topBlock(lines, 'controlApi');
  if (!ca) throw new HttpError(422, 'hub/values.yaml has no controlApi block');
  const entry = [
    `    # ${slug}: first publisher from module-optin site request ${requestId.slice(0, 8)} (verified ${publisher.via}).`,
    `    ${slug}:`,
    '      publishers:',
    `        - identity: ${publisher.identity}`,
    ...(publisher.sub ? [`          keycloakSub: ${publisher.sub}`] : []),
    '      dailyLimit: 10',
    '      pulse:',
    `        issuer: https://${keycloakHost}/realms/client-${slug}`,
    '        clientId: pulse',
    '        maxAuthAgeMinutes: 10',
  ];
  const sp = childBlock(lines, ca, 'sitePublish', 2);
  if (!sp) {
    lines.splice(
      ca.end,
      0,
      '  # Tenant-user site-publish (runbook site-module.md 4a; Pulse approval, plan 2.3).',
      '  sitePublish:',
      ...entry,
    );
    return true;
  }
  if (/^ {2}sitePublish:\s*\{\}\s*(#.*)?$/.test(lines[sp.start]))
    lines[sp.start] = '  sitePublish:';
  if (findKey(lines, slug, 4, sp.start + 1, sp.end) >= 0) return false;
  lines.splice(sp.end, 0, ...entry);
  return true;
}

/**
 * Plan the one fleet PR: { files: {path: text}, summary, changes: [...] }. Throws 409 when the spoke already has the
 * site module, 422 when the fleet files lack what the edit needs.
 */
export function planSiteFleetChange({
  slug,
  requestId,
  hubText,
  modulesText,
  publisher,
  org,
  domains = [],
  platformText = null,
  platformPath = 'bootstrap/values/axle-platform.yaml',
}) {
  const mod = readModuleFacts(modulesText);
  if (mod.names.includes(SITE_MODULE))
    throw new HttpError(
      409,
      `spoke ${slug} already has the site module (spokes/${slug}/modules.yaml); nothing to provision`,
    );
  const hub = readHubFacts(hubText, slug);
  if (!hub.domain || !hub.projectId || !hub.keycloakHost)
    throw new HttpError(422, 'hub/values.yaml lacks domain, gcp.projectId or keycloak.hostname');
  if (!mod.edgeCidrs.length)
    throw new HttpError(
      422,
      `spokes/${slug}/modules.yaml has no module with network.keycloak.cidrs to copy the edge address from`,
    );
  if (!mod.toolsImage)
    throw new HttpError(422, `spokes/${slug}/modules.yaml has no pinned tools.image to reuse`);
  if (!publisher || !EMAIL_RE.test(String(publisher.identity || '')))
    throw new HttpError(422, 'no verified tenant human to list as first publisher');
  const repo = hub.contentRepo?.repo || `${org}/${slug}-content`;
  if (hub.contentRepo?.paths && !hub.contentRepo.paths.some((p) => p === 'site/**'))
    throw new HttpError(
      409,
      `runners.tenantContentRepos.${slug} lists paths without site/**; add it by hand (list form)`,
    );
  if (domains.length && platformText == null)
    throw new HttpError(
      422,
      `fleet file ${platformPath} not found (custom domains go into its edge.siteCustomDomains)`,
    );
  const modules = addSiteModule(modulesText, {
    slug,
    domain: hub.domain,
    projectId: hub.projectId,
    edgeCidrs: mod.edgeCidrs,
    toolsImage: mod.toolsImage,
    serviceAccount: mod.docsModule ? 'module-docs' : 'pulse',
    requestId,
    domains,
  });
  const lines = hubText.split('\n');
  const changes = ['modules.yaml site entry'];
  if (addRealmClient(lines, { slug, domain: hub.domain, requestId }))
    changes.push('realm client site');
  if (addTenantContentRepo(lines, { slug, repo }))
    changes.push(`runners.tenantContentRepos.${slug}`);
  if (addSitePublish(lines, { slug, keycloakHost: hub.keycloakHost, publisher, requestId }))
    changes.push(`controlApi.sitePublish.${slug}`);
  // Hub path for the same content repo. Tenant paths (tenantContentRepos / tenantPaths) are not widened.
  if (addAllowedRepo(lines, repo)) changes.push(`runners.allowedRepos ${repo}`);
  if (addHubRepoPolicy(lines, repo)) changes.push(`runners.repoPolicies.${repo}`);
  const hubEdited = lines.join('\n');
  const files = { [`spokes/${slug}/modules.yaml`]: modules };
  if (hubEdited !== hubText) files['hub/values.yaml'] = hubEdited;
  if (domains.length) {
    const platform = addSiteCustomDomains(platformText, domains);
    if (platform.added.length) {
      files[platformPath] = platform.text;
      changes.push(`edge.siteCustomDomains ${platform.added.join(', ')}`);
    }
    changes.push(`site.prod.domains ${domains.join(', ')}`);
  }
  return {
    files,
    changes,
    contentRepo: repo,
    domain: hub.domain,
    docsBucket: `${hub.projectId}-${slug}-docs`,
    displayName: hub.realm?.displayName || '',
    urls: siteUrls(slug, hub.domain),
    summary: `site module for ${slug}: ${changes.join(', ')}`,
  };
}

export function siteUrls(slug, domain) {
  return {
    dev: `https://site-dev.${slug}.${domain}/`,
    prod: `https://www.${slug}.${domain}/`,
    pulse: `https://${slug}-pulse.${domain}/website`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Content repository: the seed brief and the CI steps.

/** The runner brief's ops: the template files with the tenant title (and description) set. */
export function seedOps({ title, description }) {
  const yamlStr = (s) => JSON.stringify(String(s));
  let siteYaml = SITE_TEMPLATE['site.yaml'];
  if (title) siteYaml = siteYaml.replace(/^title: .*$/m, `title: ${yamlStr(title)}`);
  if (description)
    siteYaml = siteYaml.replace(/^description: .*$/m, `description: ${yamlStr(description)}`);
  return [
    { op: 'write', path: 'site/site.yaml', content: siteYaml },
    { op: 'write', path: 'site/redirects.yaml', content: SITE_TEMPLATE['redirects.yaml'] },
  ];
}

const CONTENT_TEMPLATE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'templates',
  'content-repo',
);
/** Standard content-repo files (docs/templates/content-repo points here). The owner placeholder is filled per tenant. */
export const CONTENT_REPO_TEMPLATES = Object.freeze({
  checkSite: readFileSync(join(CONTENT_TEMPLATE_DIR, 'check-site.sh'), 'utf8'),
  codeowners: readFileSync(join(CONTENT_TEMPLATE_DIR, 'CODEOWNERS'), 'utf8'),
});

/** Hub admin. A CODEOWNERS line that names a missing team is ignored, so the default is this user. */
export const DEFAULT_SITE_CODEOWNER = '@clean-casey';
const CODEOWNER_RE =
  /^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\/[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?)?$/;

/** Paths the site check and the Brightwire file both cover. Missing ones are appended; present ones are kept. */
const SITE_OWNER_RULES = [
  { re: /^\/site\/pages\/[^ ]*astro/m, line: '/site/pages/**/*.astro', unowned: true },
  { re: /^\/site\/components\//m, line: '/site/components/', unowned: true },
  { re: /^\/site\/site\.yaml/m, line: '/site/site.yaml' },
  { re: /^\/site\/redirects\.yaml/m, line: '/site/redirects.yaml' },
  { re: /^\/\.github\//m, line: '/.github/' },
];

function siteOwner(owner) {
  const who = owner || DEFAULT_SITE_CODEOWNER;
  if (!CODEOWNER_RE.test(who))
    throw new HttpError(
      400,
      `site CODEOWNERS owner must be a GitHub user (@name) or an existing team (@org/team); got ${who}`,
    );
  return who;
}

/** CODEOWNERS block. `owner` defaults to the hub admin; pass @org/team only when that team already exists. */
export function renderSiteCodeowners(owner = DEFAULT_SITE_CODEOWNER) {
  return CONTENT_REPO_TEMPLATES.codeowners.replaceAll('__OWNER__', siteOwner(owner));
}

/** Keep an existing CODEOWNERS file. Append only the Brightwire path lines that are missing. */
export function mergeSiteCodeowners(existing, owner = DEFAULT_SITE_CODEOWNER) {
  const who = siteOwner(owner);
  const text = String(existing || '');
  if (!text.trim()) return renderSiteCodeowners(who);
  const missing = SITE_OWNER_RULES.filter((rule) => !rule.re.test(text));
  if (!missing.length) return text.endsWith('\n') ? text : `${text}\n`;
  const extra = missing
    .map((rule) => (rule.unowned ? rule.line : `${rule.line}  ${who}`))
    .join('\n');
  return `${text.replace(/\n*$/, '\n')}${extra}\n`;
}

/** The site step, with the template script indented into the run block. */
function siteValidateLines() {
  const body = CONTENT_REPO_TEMPLATES.checkSite.replace(/\n+$/, '').split('\n');
  return [
    '      - name: site content (axle modules/site)',
    '        run: |',
    ...body.map((l) => (l ? `          ${l}` : '')),
  ];
}

function sitePublishComment(slug) {
  return [
    '      # Site module (axle modules/site; docs/runbooks/site-module.md): site/ -> website/src/main/',
    `      # on main, and on site-preview/${slug} for an optional preview (dev; last push wins).`,
    '      # A site-v* tag writes website/src/release/<tag>/ and',
    '      # website/release.json (prod). Each publish writes its .published object last, after the',
    '      # upload, so the spoke builder can see one object change. Nothing is built here.',
  ];
}

const DEV_PUBLISH_MARKER_LINES = [
  '          printf \'{"sha":"%s","ref":"%s","publishedAt":"%s"}\\n\' "$GITHUB_SHA" "$GITHUB_REF_NAME" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \\',
  '            | gcloud storage cp - "gs://$DOCS_BUCKET/website/src/main/.published" --content-type=application/json',
];
const PROD_PUBLISH_MARKER_LINES = [
  '          printf \'{"sha":"%s","ref":"%s","publishedAt":"%s"}\\n\' "$GITHUB_SHA" "$tag" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \\',
  '            | gcloud storage cp - "gs://$DOCS_BUCKET/website/release.published" --content-type=application/json',
];

// Azure hub (plan unit A3): DOCS_BUCKET is the tenant docs container as an object URL, az://<account>/<container>.
// The publish job signs in with azure/login (GitHub OIDC, federated credential on the Terraform content-publisher
// identity: Storage Blob Data Contributor on the tenant docs container, no secret) and writes with the az CLI.
const AZ_TARGET_LINE =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
  '          acct=${DOCS_BUCKET#az://}; cont=${acct#*/}; acct=${acct%%/*}; cont=${cont%%/*}';
const azUpload = (name, file) =>
  `            && az storage blob upload --auth-mode login --account-name "$acct" --container-name "$cont" --name "${name}" --file "${file}" --content-type application/json --overwrite --only-show-errors`;
const AZ_DEV_PUBLISH_MARKER_LINES = [
  '          printf \'{"sha":"%s","ref":"%s","publishedAt":"%s"}\\n\' "$GITHUB_SHA" "$GITHUB_REF_NAME" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$RUNNER_TEMP/published.json" \\',
  azUpload('website/src/main/.published', '$RUNNER_TEMP/published.json'),
];
const AZ_PROD_PUBLISH_MARKER_LINES = [
  '          printf \'{"sha":"%s","ref":"%s","publishedAt":"%s"}\\n\' "$GITHUB_SHA" "$tag" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$RUNNER_TEMP/published.json" \\',
  azUpload('website/release.published', '$RUNNER_TEMP/published.json'),
];
// Repository variables the opt-in writes on the content repo (SiteProvisioner.ci) and the login step reads.
export const AZURE_PUBLISH_VARIABLES = Object.freeze({
  AZURE_CONTENT_PUBLISHER_CLIENT_ID: 'clientId',
  AZURE_TENANT_ID: 'tenantId',
  AZURE_SUBSCRIPTION_ID: 'subscriptionId',
});
// Optional repository variables written only when configured on the hub (never reported as missing).
export const AZURE_OPTIONAL_PUBLISH_VARIABLES = Object.freeze({
  AZURE_PUBLISH_RUNNER: 'publishRunner',
});
// Route Azure publish jobs (never PR secrets/validate) to a VNet-attached runner when the repo sets AZURE_PUBLISH_RUNNER.
// biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
export const AZURE_PUBLISH_RUNNER_EXPR = "${{ vars.AZURE_PUBLISH_RUNNER || 'ubuntu-latest' }}";
const AZURE_LOGIN_LINES = [
  '      # GitHub OIDC -> Entra federated credential on the content-publisher identity (axle Terraform identities',
  "      # module): Storage Blob Data Contributor on this tenant's docs container. Repository variables, no secret.",
  '      - uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906 # v3.1.0',
  '        with:',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
  '          client-id: ${{ vars.AZURE_CONTENT_PUBLISHER_CLIENT_ID }}',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
  '          tenant-id: ${{ vars.AZURE_TENANT_ID }}',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
  '          subscription-id: ${{ vars.AZURE_SUBSCRIPTION_ID }}',
];

/** Upload lines of the standard site steps: `gcloud storage cp` on gcp, `az storage blob upload` on azure. */
const isUploadLine = (l) => l.includes('gcloud storage cp') || l.includes('az storage blob upload');

/**
 * Insert the last-write marker after a standard upload step (gcloud on gcp, az on azure, matched to the upload
 * that is there). No-op when that upload line is absent or the marker is already there.
 */
function ensurePublishMarkers(lines) {
  let changed = false;
  const joined = () => lines.join('\n');
  const insertAfter = (objectPath, markerPath, gcpExtra, azExtra) => {
    if (joined().includes(`${markerPath}"`) || joined().includes(`/${markerPath}" `)) return;
    const at = lines.findIndex((l) => isUploadLine(l) && l.includes(objectPath));
    if (at < 0) return;
    lines.splice(at + 1, 0, ...(lines[at].includes('az storage blob upload') ? azExtra : gcpExtra));
    changed = true;
  };
  insertAfter(
    'website/src/main/.source.json',
    'website/src/main/.published',
    DEV_PUBLISH_MARKER_LINES,
    AZ_DEV_PUBLISH_MARKER_LINES,
  );
  insertAfter(
    'website/release.json',
    'website/release.published',
    PROD_PUBLISH_MARKER_LINES,
    AZ_PROD_PUBLISH_MARKER_LINES,
  );
  return changed;
}

/** The heavy publish job writes dev from main. site-preview/<slug> is the publish-preview job. */
const MAIN_DEV_IF = "        if: github.ref == 'refs/heads/main'";

/**
 * On azure the generated steps read the storage account and container from DOCS_BUCKET, so the workflow's env entry
 * has to be an az:// object URL. A bare bucket name (the gcp form) is rewritten from the hub's site bucket template
 * (SITE_BUCKET_TEMPLATE, az://<account>/{slug}-docs) when there is one; otherwise the opt-in refuses (422) and the
 * content repo is fixed by hand. Returns true when a line changed.
 */
function ensureAzureDocsBucket(lines, slug, siteBucketTemplate) {
  const at = lines.findIndex((l) => /^ {2}DOCS_BUCKET:\s*\S/.test(l));
  const current =
    at < 0
      ? ''
      : lines[at]
          .replace(/^ {2}DOCS_BUCKET:\s*/, '')
          .trim()
          .replace(/^(['"])(.*)\1$/, '$2');
  const isAz = (v) => {
    try {
      return parseObjectUrl(v).provider === 'azure';
    } catch {
      return false;
    }
  };
  if (isAz(current)) return false;
  const template = String(siteBucketTemplate || '');
  const target =
    template.includes('{slug}') && isAz(fillObjectUrl(template, { slug }))
      ? parseObjectUrl(fillObjectUrl(template, { slug })).root
      : '';
  if (!target) {
    throw new HttpError(
      422,
      `content workflow publish.yml env DOCS_BUCKET must be an az:// object URL on an azure hub (az://<account>/<container>); set it by hand (docs/runbooks/site-module.md section 3)`,
    );
  }
  const line = `  DOCS_BUCKET: ${target}`;
  if (at >= 0) lines[at] = line;
  else {
    const env = lines.findIndex((l) => /^env:\s*$/.test(l));
    if (env < 0)
      throw new HttpError(
        422,
        'content workflow publish.yml does not have the expected shape (env block); add the site steps by hand (docs/runbooks/site-module.md section 3)',
      );
    lines.splice(env + 1, 0, line);
  }
  return true;
}

/** On azure, the publish job's azure/login step after its checkout (none when one is already there). */
function ensureAzureLogin(lines) {
  if (lines.some((l) => /^\s*- uses: azure\/login@/.test(l))) return false;
  const job = lines.findIndex((l) => /^ {2}publish:\s*$/.test(l));
  if (job < 0) return false;
  const checkout = lines.findIndex((l, i) => i > job && /^ {6}- uses: actions\/checkout@/.test(l));
  if (checkout < 0) return false;
  let end = checkout + 1;
  while (end < lines.length && /^ {8}\S/.test(lines[end])) end++;
  lines.splice(end, 0, ...AZURE_LOGIN_LINES);
  return true;
}

/**
 * On azure, route only `publish` and `publish-preview` through `vars.AZURE_PUBLISH_RUNNER || 'ubuntu-latest'`.
 * Leaves `secrets`, `validate`, and any custom non-`ubuntu-latest` `runs-on:` untouched.
 */
function ensureAzurePublishRunner(lines) {
  let changed = false;
  for (const jobKey of ['publish', 'publish-preview']) {
    const block = jobBlock(lines, jobKey);
    if (!block) continue;
    for (let i = block.at + 1; i < block.end; i++) {
      if (lines[i] === '    runs-on: ubuntu-latest') {
        lines[i] = `    runs-on: ${AZURE_PUBLISH_RUNNER_EXPR}`;
        changed = true;
        break;
      }
      if (/^ {4}runs-on:/.test(lines[i])) break;
    }
  }
  return changed;
}

/**
 * Dev source publishes on a push to main (an agent's merged PR updates dev with no extra step) and on a
 * push to site-preview/<slug> (the publish-preview job; the next main push replaces it).
 * Production stays the site-v* tag that an approved site-publish creates.
 * On azure the same split uses az storage blob sync/upload (plan unit A3).
 */
const MAIN_SITE_GUARD_ENV_LINES = [
  '        env:',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
  '          BEFORE_SHA: ${{ github.event.before }}',
];

const MAIN_SITE_GUARD_LINES = [
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion is literal text
  '          if [ "${GITHUB_REF_NAME:-}" = "main" ] && [ -n "${BEFORE_SHA:-}" ] && [ "$BEFORE_SHA" != "0000000000000000000000000000000000000000" ]; then',
  '            if git cat-file -e "$BEFORE_SHA^{commit}" 2>/dev/null || git fetch --depth=2 origin "$BEFORE_SHA" 2>/dev/null; then',
  '              if ! git diff --name-only "$BEFORE_SHA" "$GITHUB_SHA" -- site/ | grep -q .; then',
  '                echo "no site/ changes on main; skipping dev source sync"',
  '                exit 0',
  '              fi',
  '            elif ! git diff-tree --no-commit-id --name-only -r HEAD -- site/ | grep -q .; then',
  '              echo "no site/ changes in HEAD on main; skipping dev source sync"',
  '              exit 0',
  '            fi',
  '          fi',
];

function devPublishRunLines({ mainGuard = false } = {}) {
  return [
    '          set -euo pipefail',
    '          [ -d site ] || { echo "no site/"; exit 0; }',
    ...(mainGuard ? MAIN_SITE_GUARD_LINES : []),
    '          gcloud storage rsync site "gs://$DOCS_BUCKET/website/src/main" --recursive --delete-unmatched-destination-objects --exclude \'^README\\.md$|\\.gitkeep$\'',
    '          printf \'{"sha":"%s","ref":"%s","publishedAt":"%s"}\\n\' "$GITHUB_SHA" "$GITHUB_REF_NAME" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \\',
    '            | gcloud storage cp - "gs://$DOCS_BUCKET/website/src/main/.source.json" --content-type=application/json',
    ...DEV_PUBLISH_MARKER_LINES,
  ];
}

function devPublishRunLinesAzure({ mainGuard = false } = {}) {
  return [
    '          set -euo pipefail',
    '          [ -d site ] || { echo "no site/"; exit 0; }',
    ...(mainGuard ? MAIN_SITE_GUARD_LINES : []),
    AZ_TARGET_LINE,
    '          az storage blob sync --auth-mode login --account-name "$acct" --container "$cont" --source site --destination website/src/main --delete-destination true --exclude-path README.md --exclude-pattern \'.gitkeep\' --only-show-errors',
    '          printf \'{"sha":"%s","ref":"%s","publishedAt":"%s"}\\n\' "$GITHUB_SHA" "$GITHUB_REF_NAME" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$RUNNER_TEMP/source.json" \\',
    azUpload('website/src/main/.source.json', '$RUNNER_TEMP/source.json'),
    ...AZ_DEV_PUBLISH_MARKER_LINES,
  ];
}

function sitePublishSteps(slug, cloudProvider = 'gcp') {
  if (cloudProvider === 'azure') return sitePublishStepsAzure(slug);
  return [
    ...sitePublishComment(slug),
    '      - name: publish site (dev source)',
    MAIN_DEV_IF,
    ...MAIN_SITE_GUARD_ENV_LINES,
    '        run: |',
    ...devPublishRunLines({ mainGuard: true }),
    '      - name: publish site release (site-v* tag)',
    "        if: startsWith(github.ref, 'refs/tags/site-v')",
    '        run: |',
    '          set -euo pipefail',
    '          [ -d site ] || { echo "::error::tag site-v* on a commit without site/"; exit 1; }',
    '          tag="$GITHUB_REF_NAME"',
    '          gcloud storage rsync site "gs://$DOCS_BUCKET/website/src/release/$tag" --recursive --exclude \'^README\\.md$|\\.gitkeep$\'',
    '          printf \'{"sha":"%s","ref":"%s","publishedAt":"%s"}\\n\' "$GITHUB_SHA" "$tag" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \\',
    '            | gcloud storage cp - "gs://$DOCS_BUCKET/website/src/release/$tag/.source.json" --content-type=application/json',
    '          printf \'{"tag":"%s","sha":"%s","publishedAt":"%s"}\\n\' "$tag" "$GITHUB_SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \\',
    '            | gcloud storage cp - "gs://$DOCS_BUCKET/website/release.json" --content-type=application/json',
    ...PROD_PUBLISH_MARKER_LINES,
    '          echo "release $tag published; the site module\'s prod build follows"',
  ];
}

/** The same steps on an azure hub: az storage blob sync / upload into az://<account>/<container> (DOCS_BUCKET). */
function sitePublishStepsAzure(slug) {
  return [
    ...sitePublishComment(slug),
    '      - name: publish site (dev source)',
    MAIN_DEV_IF,
    ...MAIN_SITE_GUARD_ENV_LINES,
    '        run: |',
    ...devPublishRunLinesAzure({ mainGuard: true }),
    '      - name: publish site release (site-v* tag)',
    "        if: startsWith(github.ref, 'refs/tags/site-v')",
    '        run: |',
    '          set -euo pipefail',
    '          [ -d site ] || { echo "::error::tag site-v* on a commit without site/"; exit 1; }',
    '          tag="$GITHUB_REF_NAME"',
    AZ_TARGET_LINE,
    '          az storage blob sync --auth-mode login --account-name "$acct" --container "$cont" --source site --destination "website/src/release/$tag" --delete-destination false --exclude-path README.md --exclude-pattern \'.gitkeep\' --only-show-errors',
    '          printf \'{"sha":"%s","ref":"%s","publishedAt":"%s"}\\n\' "$GITHUB_SHA" "$tag" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$RUNNER_TEMP/source.json" \\',
    azUpload('website/src/release/$tag/.source.json', '$RUNNER_TEMP/source.json'),
    '          printf \'{"tag":"%s","sha":"%s","publishedAt":"%s"}\\n\' "$tag" "$GITHUB_SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$RUNNER_TEMP/release.json" \\',
    azUpload('website/release.json', '$RUNNER_TEMP/release.json'),
    ...AZ_PROD_PUBLISH_MARKER_LINES,
    '          echo "release $tag published; the site module\'s prod build follows"',
  ];
}

const CODEOWNERS_PATH = '.github/CODEOWNERS';
const PUBLISH_WORKFLOW_PATH = '.github/workflows/publish.yml';

/**
 * Files a content repo needs so the Brightwire override setup is the default. The site check is
 * embedded in publish.yml (the structure check refuses .sh outside kiosk/). Dev source publishes
 * from main and from site-preview/<slug>. `owner` defaults to the hub admin. `cloudProvider` is the hub's:
 * azure writes the site steps with azure/login and the az CLI, and `siteBucketTemplate` (az://<account>/{slug}-docs)
 * fills a DOCS_BUCKET that is not an az:// URL yet (plan unit A3).
 */
export function contentRepoStandardFiles({
  slug,
  publishText,
  codeownersText = '',
  owner = DEFAULT_SITE_CODEOWNER,
  cloudProvider = 'gcp',
  siteBucketTemplate = '',
}) {
  return {
    [PUBLISH_WORKFLOW_PATH]: patchContentWorkflow(publishText, slug, {
      cloudProvider,
      siteBucketTemplate,
    }),
    [CODEOWNERS_PATH]: mergeSiteCodeowners(codeownersText, owner),
  };
}

/** True when publish.yml already runs on site-v* tags and writes the dev source. */
export function workflowPublishesSite(text) {
  return /refs\/tags\/site-v/.test(text || '') && /website\/src\/main/.test(text || '');
}

const OLD_SITE_COMMENT = [
  '      # Site module (axle modules/site; docs/runbooks/site-module.md): site/ -> website/src/main/ on main (dev',
  '      # target), website/src/release/<tag>/ plus the release marker website/release.json on a site-v* tag',
  '      # (prod target). The builder runs inside the spoke; nothing is built here.',
].join('\n');

/** Steps of the publish job that stay on main once the workflow also runs for preview and site-v* tags. */
const MAIN_ONLY_STEPS = [
  'publish brand kit',
  'publish dashboards',
  'publish kiosk bundles (immutable, sha-addressed)',
  'publish docs (PageForge)',
  'publish wiki',
];

function requireSlug(slug) {
  if (!SLUG_RE.test(String(slug || ''))) throw new HttpError(400, `bad tenant slug ${slug}`);
  return slug;
}

/**
 * Dev publish on the heavy job runs on main. A dev step that runs only on the preview branch (the first
 * cut of this standard, 2026-10-06) is widened back to main. The preview branch itself is the
 * publish-preview job (ensurePreviewFastPath), which does not wait on gitleaks or schema.
 * Main-only steps stay on main.
 */
function alignPublishTriggers(lines, slug) {
  let changed = false;
  const preview = `site-preview/${slug}`;
  const joined = lines.join('\n');
  const commentAt = joined.indexOf(OLD_SITE_COMMENT);
  if (commentAt >= 0) {
    const rewritten = joined
      .replace(OLD_SITE_COMMENT, sitePublishComment(slug).join('\n'))
      .split('\n');
    lines.splice(0, lines.length, ...rewritten);
    changed = true;
  }
  const push = lines.findIndex((l) => /^ {2}push:\s*$/.test(l));
  if (push >= 0 && lines[push + 1] === '    branches: [main]') {
    lines[push + 1] = `    branches: [main, ${preview}]`;
    changed = true;
  }
  // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
  const devAt = lines.findIndex((l) => l === '      - name: publish site (dev source)');
  if (devAt >= 0 && lines[devAt + 1] === `        if: github.ref == 'refs/heads/${preview}'`) {
    lines[devAt + 1] = MAIN_DEV_IF;
    changed = true;
  }
  const previewOnlyComment = `      # on site-preview/${slug} (dev). A site-v* tag writes website/src/release/<tag>/ and`;
  const commentLine = lines.indexOf(previewOnlyComment);
  if (commentLine >= 0) {
    lines.splice(commentLine, 1, ...sitePublishComment(slug).slice(1, 3));
    changed = true;
  }
  for (const name of MAIN_ONLY_STEPS) {
    // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
    const at = lines.findIndex((l) => l === `      - name: ${name}`);
    if (at < 0) continue;
    if (!/^ {8}if:/.test(lines[at + 1] || '')) {
      lines.splice(at + 1, 0, "        if: github.ref == 'refs/heads/main'");
      changed = true;
    }
  }
  return changed;
}

function jobBlock(lines, jobKey) {
  // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
  const at = lines.findIndex((l) => l === `  ${jobKey}:`);
  if (at < 0) return null;
  let end = at + 1;
  while (end < lines.length && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[end])) end++;
  return { at, end };
}

/** secrets and validate still run on pull requests and on main. A preview push skips them. */
function ensureJobSkipsPreview(lines, jobKey, slug) {
  const block = jobBlock(lines, jobKey);
  if (!block) return false;
  const body = lines.slice(block.at, block.end);
  if (body.some((l) => l.trim().startsWith('if:') && l.includes(`site-preview/${slug}`)))
    return false;
  const runs = body.findIndex((l) => /^ {4}runs-on:/.test(l));
  lines.splice(
    block.at + (runs >= 0 ? runs + 1 : 1),
    0,
    `    if: github.event_name == 'pull_request' || github.ref != 'refs/heads/site-preview/${slug}'`,
  );
  return true;
}

/** Checkout plus cloud auth from the heavy publish job (gcloud on gcp, azure/login on azure), or null. */
function publishPreamble(lines) {
  const job = lines.findIndex((l) => /^ {2}publish:\s*$/.test(l));
  if (job < 0) return null;
  const steps = lines.findIndex((l, i) => i > job && l === '    steps:');
  if (steps < 0) return null;
  let end = steps + 1;
  while (
    end < lines.length &&
    !/^ {6}- name:/.test(lines[end]) &&
    !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[end])
  )
    end++;
  const preamble = lines.slice(steps, end);
  if (
    !preamble.some(
      (l) =>
        l.includes('google-github-actions/auth') ||
        l.includes('setup-gcloud') ||
        l.includes('azure/login'),
    )
  )
    return null;
  return preamble;
}

/**
 * A push to site-preview/<slug> runs the embedded site check and the dev publish, and does not `needs`
 * the full-history gitleaks job or the npm schema job. Pull requests, pushes to main, and site-v* tags
 * keep those checks on the heavy publish job. The dev step on that job stays main-only.
 */
function ensurePreviewFastPath(lines, slug, { cloudProvider = 'gcp' } = {}) {
  let changed = false;
  const azure =
    cloudProvider === 'azure' ||
    lines.some((l) => l.includes('azure/login') || l.includes('az storage blob'));
  const previewRef = `refs/heads/site-preview/${slug}`;
  const previewClause = ` || github.ref == '${previewRef}'`;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      !line.trim().startsWith('if:') ||
      !line.includes('github.event_name') ||
      !line.includes(previewClause)
    )
      continue;
    lines[i] = line.replace(previewClause, '');
    changed = true;
  }
  // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
  const devAt = lines.findIndex((l) => l === '      - name: publish site (dev source)');
  const orIf = `        if: github.ref == 'refs/heads/main' || github.ref == '${previewRef}'`;
  const previewOnly = `        if: github.ref == '${previewRef}'`;
  if (devAt >= 0 && (lines[devAt + 1] === orIf || lines[devAt + 1] === previewOnly)) {
    lines[devAt + 1] = MAIN_DEV_IF;
    changed = true;
  }
  if (ensureJobSkipsPreview(lines, 'secrets', slug)) changed = true;
  if (ensureJobSkipsPreview(lines, 'validate', slug)) changed = true;
  if (lines.some((l) => l === '  publish-preview:')) return changed;
  const preamble = publishPreamble(lines);
  if (!preamble) return changed;
  if (lines.length && lines[lines.length - 1] !== '') lines.push('');
  lines.push(
    '  publish-preview:',
    '    name: publish dev preview',
    `    if: github.event_name == 'push' && github.ref == '${previewRef}'`,
    `    runs-on: ${azure ? AZURE_PUBLISH_RUNNER_EXPR : 'ubuntu-latest'}`,
    ...preamble,
    ...siteValidateLines(),
    '      - name: publish site (dev source)',
    '        run: |',
    ...(azure ? devPublishRunLinesAzure() : devPublishRunLines()),
  );
  return true;
}

/**
 * Bring an existing content workflow onto Brightwire's site check.
 * A workflow that does not publish the site yet is patched in full (new spokes).
 * The old inline "content only" step, and a step that shells out to check-site.sh, are replaced
 * with the embedded check, and dev publish runs on main and site-preview/<slug>.
 * A hand-edited site step is left unchanged. Brightwire's own workflow stays when that step is
 * custom and the file already names site-preview/<slug>.
 */
export function upgradePublishedWorkflow(
  text,
  slug,
  { cloudProvider = 'gcp', siteBucketTemplate = '' } = {},
) {
  const tenant = requireSlug(slug);
  const raw = String(text || '');
  const newline = (s) => (s.endsWith('\n') ? s : `${s}\n`);
  if (!workflowPublishesSite(raw))
    return {
      text: patchContentWorkflow(raw, tenant, { cloudProvider, siteBucketTemplate }),
      changed: true,
      reason: 'added the site publish steps',
    };
  const lines = raw.replace(/\n+$/, '').split('\n');
  // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
  const at = lines.findIndex((l) => l === '      - name: site content (axle modules/site)');
  const preview = raw.includes(`site-preview/${tenant}`);
  if (at < 0) {
    return {
      text: newline(raw),
      changed: false,
      reason: preview
        ? `hand-edited workflow already has site-preview/${tenant}`
        : 'no site content step; edit by hand',
    };
  }
  let end = at + 1;
  while (end < lines.length && !/^ {6}- name:/.test(lines[end])) end++;
  const inline = lines.slice(at, end).join('\n');
  const standard = inline.includes('# axle-site-check');
  const legacy =
    inline.includes('site/ holds content only') ||
    inline.includes('bash .github/axle/check-site.sh');
  if (!standard && !legacy) {
    return {
      text: newline(raw),
      changed: false,
      reason: preview
        ? `hand-edited site step already has site-preview/${tenant}`
        : 'site content step is not the standard inline check; edit by hand',
    };
  }
  const next = legacy
    ? [...lines.slice(0, at), ...siteValidateLines(), ...lines.slice(end)]
    : lines;
  const triggers = alignPublishTriggers(next, tenant);
  const markers = ensurePublishMarkers(next);
  const fast = ensurePreviewFastPath(next, tenant, { cloudProvider });
  const isAzure =
    cloudProvider === 'azure' ||
    next.some((l) => l.includes('azure/login') || l.includes('az storage blob'));
  const runner = isAzure ? ensureAzurePublishRunner(next) : false;
  const reason = legacy
    ? `replaced the site check and aligned publish triggers with site-preview/${tenant}`
    : fast
      ? `preview pushes to site-preview/${tenant} publish dev without waiting on gitleaks or schema`
      : markers && triggers
        ? `aligned publish triggers with site-preview/${tenant} and added the publish markers`
        : markers
          ? 'added the publish markers after the site upload'
          : triggers
            ? `aligned publish triggers with site-preview/${tenant}`
            : runner
              ? 'routed Azure publish jobs through vars.AZURE_PUBLISH_RUNNER'
              : 'already the Brightwire site check';
  return {
    text: `${next.join('\n')}\n`,
    changed: legacy || triggers || markers || fast || runner,
    reason,
  };
}

/**
 * Add the site steps to the tenant content repo's .github/workflows/publish.yml (runbook section 3):
 * push to main and site-preview/<slug>, site-v* tags, the embedded site check, the heavy publish job on
 * main and site-v* (it still needs gitleaks and schema), a publish-preview job for site-preview/<slug>
 * that runs the site check and the dev upload without those needs, main-only guards on
 * brand/dashboards/kiosk/docs/wiki, and the release publish on site-v*. Unchanged when the workflow
 * already publishes the site; throws 422 when an anchor is missing (edit by hand). On an azure hub
 * (`cloudProvider`) those publish steps use az storage blob sync/upload, the heavy job and the preview
 * job gain an azure/login step, and env DOCS_BUCKET must be an az:// object URL (filled from
 * `siteBucketTemplate` when it is not) (plan unit A3).
 */
export function patchContentWorkflow(
  text,
  slug,
  { cloudProvider = 'gcp', siteBucketTemplate = '' } = {},
) {
  const tenant = requireSlug(slug);
  if (workflowPublishesSite(text)) return text;
  const lines = text.replace(/\n+$/, '').split('\n');
  const fail = (what) => {
    throw new HttpError(
      422,
      `content workflow publish.yml does not have the expected shape (${what}); add the site steps by hand (docs/runbooks/site-module.md section 3)`,
    );
  };
  const push = lines.findIndex((l) => /^ {2}push:\s*$/.test(l));
  if (push < 0 || lines[push + 1] !== '    branches: [main]') fail('on.push.branches: [main]');
  lines[push + 1] = `    branches: [main, site-preview/${tenant}]`;
  lines.splice(
    push + 2,
    0,
    "    tags: ['site-v*']     # release snapshots for the site module (Control API site-publish)",
  );
  const structure = lines.findIndex((l) => /^ {6}- name: structure\b/.test(l));
  if (structure < 0) fail('validate step "structure"');
  lines.splice(structure, 0, ...siteValidateLines());
  // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
  const cond = lines.findIndex(
    (l) => l === "    if: github.event_name == 'push' && github.ref == 'refs/heads/main'",
  );
  if (cond < 0) fail('publish job condition');
  lines[cond] =
    `    if: github.event_name == 'push' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/site-v'))`;
  for (const name of MAIN_ONLY_STEPS) {
    // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
    const at = lines.findIndex((l) => l === `      - name: ${name}`);
    if (at < 0) continue; // a repo without that step has nothing to guard
    if (!/^ {8}if:/.test(lines[at + 1] || ''))
      lines.splice(at + 1, 0, "        if: github.ref == 'refs/heads/main'");
  }
  const publishJob = lines.findIndex((l) => /^ {2}publish:\s*$/.test(l));
  if (publishJob < 0) fail('publish job');
  if (lines.slice(publishJob + 1).some((l) => /^ {2}[A-Za-z0-9_-]+:\s*$/.test(l)))
    fail('publish is not the last job');
  if (cloudProvider === 'azure') {
    ensureAzureDocsBucket(lines, tenant, siteBucketTemplate);
    ensureAzureLogin(lines);
    ensureAzurePublishRunner(lines);
  }
  lines.push(...sitePublishSteps(tenant, cloudProvider));
  ensurePreviewFastPath(lines, tenant, { cloudProvider });
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// The verified tenant human.

/**
 * Verifies a tenant-realm ID token (Pulse's signed-in user) for the identity alone: signature against the realm JWKS,
 * iss https://<keycloak host>/realms/client-<slug>, aud pulse, exp, typ ID, sub, verified email, a sign-in within
 * maxAuthAgeMinutes. No publisher list (the user is not one yet): it only proves who asked. Signature through
 * oidc.js verifyJwsSignature (the algorithms the human principal accepts; never none or HMAC). Never stored or logged.
 */
export class TenantIdTokenVerifier {
  constructor({
    issuerFor,
    clientId = 'pulse',
    maxAuthAgeMinutes = 10,
    fetch: fetchImpl = globalThis.fetch,
    now = Date.now,
  }) {
    this.issuerFor = issuerFor; // async (slug) -> issuer URL
    this.clientId = clientId;
    this.maxAuthAgeMinutes = maxAuthAgeMinutes;
    this.fetch = fetchImpl;
    this.now = now;
    this.caches = new Map();
  }

  async verify(slug, token) {
    const bad = (reason) => new HttpError(401, `invalid ID token: ${reason}`);
    if (!looksLikeJwt(token)) throw bad('malformed');
    const [h, p, s] = token.split('.');
    let header;
    let claims;
    try {
      header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    } catch {
      throw bad('malformed');
    }
    if (
      !header ||
      typeof header !== 'object' ||
      !claims ||
      typeof claims !== 'object' ||
      Array.isArray(claims)
    )
      throw bad('malformed');
    if (header.crit !== undefined) throw bad('critical header not supported');
    const issuer = await this.issuerFor(slug);
    if (!issuer || claims.iss !== issuer) throw bad('issuer not accepted');
    if (typeof header.kid !== 'string' || !header.kid) throw bad('kid missing');
    let cache = this.caches.get(issuer);
    if (!cache) {
      cache = new JwksCache({
        url: `${issuer}/protocol/openid-connect/certs`,
        fetch: this.fetch,
        now: this.now,
      });
      this.caches.set(issuer, cache);
    }
    const key = await cache.get(header.kid);
    if (!key) throw bad('unknown signing key');
    if (!verifyJwsSignature(header.alg, key, `${h}.${p}`, s)) throw bad('bad signature');
    const t = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp <= t - CLOCK_SKEW_SECONDS)
      throw bad('expired');
    if (
      claims.iat !== undefined &&
      (typeof claims.iat !== 'number' || claims.iat > t + CLOCK_SKEW_SECONDS)
    )
      throw bad('issued in the future');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.clientId) || (claims.azp !== undefined && claims.azp !== this.clientId))
      throw bad('audience not accepted');
    if (claims.typ !== undefined && claims.typ !== 'ID') throw bad('not an ID token');
    if (typeof claims.sub !== 'string' || !SUB_RE.test(claims.sub)) throw bad('sub missing');
    if (
      typeof claims.auth_time !== 'number' ||
      t - claims.auth_time > this.maxAuthAgeMinutes * 60 + CLOCK_SKEW_SECONDS
    )
      throw bad(`sign-in older than ${this.maxAuthAgeMinutes} minutes; sign in again`);
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email)) throw new HttpError(403, 'the ID token carries no email');
    if (claims.email_verified !== true)
      throw new HttpError(403, 'the requester email is not verified');
    return { identity: email, sub: claims.sub };
  }
}

// ---------------------------------------------------------------------------------------------------------------

const RUNNER_PRINCIPAL = (id) => ({
  kind: 'control-api',
  slug: null,
  requester: `control-api:request:${id}`,
});
const API_PRINCIPAL = { kind: 'control-api', slug: null, requester: 'control-api' };
const TERMINAL_RUNNER = ['failed', 'timed-out', 'cancelled'];

export class SiteProvisioner {
  /**
   * `secrets` (secrets.js Secrets), `runners` (runners.js Runners), `github` (App client), `kube` (Argo reads),
   * `fleet` {repo, base}, `identityVerifier` ({verify(slug, idToken) -> {identity, sub}}; TenantIdTokenVerifier by
   * default when absent), `argocdNamespace`, `timeoutMinutes` (rollout budget after the fleet merge).
   */
  constructor({
    secrets = null,
    runners = null,
    github = null,
    kube = null,
    audit = null,
    chat = null,
    fleet = {},
    identityVerifier = undefined,
    argocdNamespace = 'argocd',
    timeoutMinutes = 90,
    now = Date.now,
    fetch: fetchImpl = globalThis.fetch,
    cloudProvider = 'gcp',
    edge = {},
    siteBucketTemplate = '',
    contentPublisher = {},
    resolver = dnsPromises,
  }) {
    this.secrets = secrets;
    this.runners = runners;
    this.github = github;
    this.kube = kube;
    this.audit = audit;
    this.chat = chat;
    this.fleet = { repo: '', base: 'main', ...fleet };
    this.argocdNamespace = argocdNamespace;
    this.timeoutMinutes = timeoutMinutes;
    // Custom domains (azure, plan unit A4): the edge customers point their DNS at, and the platform values file.
    this.cloudProvider = cloudProvider;
    this.edge = {
      hostname: '',
      addresses: [],
      platformValuesPath: 'bootstrap/values/axle-platform.yaml',
      ...edge,
    };
    // Content-repo publish on azure (plan unit A3): the tenant docs container template (az://<account>/{slug}-docs) the
    // generated steps address, and the repository variables azure/login reads (Entra tenant, content-publisher client
    // id, subscription). Any missing value leaves the variables to a human; the opt-in records which were written.
    this.siteBucketTemplate = siteBucketTemplate;
    this.contentPublisher = {
      tenantId: '',
      clientId: '',
      subscriptionId: '',
      publishRunner: '',
      ...contentPublisher,
    };
    this.resolver = resolver;
    this.now = now;
    this.hubCache = null;
    this.identityVerifier =
      identityVerifier !== undefined
        ? identityVerifier
        : new TenantIdTokenVerifier({
            issuerFor: async (slug) => {
              const f = await this.hubFile();
              const host = f ? readHubFacts(f.text, slug).keycloakHost : '';
              return host ? `https://${host}/realms/client-${slug}` : '';
            },
            fetch: fetchImpl,
            now,
          });
  }

  get org() {
    return String(this.fleet.repo || '').split('/')[0] || '';
  }

  async hubFile() {
    if (this.hubCache && this.hubCache.exp > this.now()) return this.hubCache.file;
    if (!this.github || !this.fleet.repo) return null;
    const file = await this.github.getFile(this.fleet.repo, 'hub/values.yaml', this.fleet.base);
    this.hubCache = { file, exp: this.now() + 60_000 };
    return file;
  }

  /**
   * At request creation (requests.js create): resolve the verified tenant human, strip the ID token, refuse early
   * when the spoke already has the module. Returns the input to store; `payload.requestedBy` is server-set only.
   */
  async prepare(slug, input, principal) {
    if (this.github && this.fleet.repo) {
      const mods = await this.github.getFile(
        this.fleet.repo,
        `spokes/${slug}/modules.yaml`,
        this.fleet.base,
      );
      if (mods && readModuleFacts(mods.text).names.includes(SITE_MODULE))
        throw new HttpError(
          409,
          `spoke ${slug} already has the site module (spokes/${slug}/modules.yaml); nothing to provision`,
        );
    }
    const payload = { ...input.payload };
    const idToken = payload.idToken;
    delete payload.idToken;
    let requestedBy = null;
    if (
      principal?.kind === 'human' &&
      principal.binding === `tenant:${slug}` &&
      EMAIL_RE.test(String(principal.email || ''))
    ) {
      requestedBy = {
        identity: principal.email,
        sub: principal.subject || null,
        via: 'tenant-realm operator token',
      };
    } else if (idToken) {
      if (!this.identityVerifier)
        throw new HttpError(503, 'ID token verification is not configured');
      const who = await this.identityVerifier.verify(slug, idToken);
      requestedBy = {
        identity: who.identity,
        sub: who.sub || null,
        via: 'tenant-realm ID token (Pulse sign-in)',
      };
    }
    if (!requestedBy) {
      throw new HttpError(
        422,
        "module-optin site needs a verified tenant human as the first site publisher: the request must carry the signed-in user's tenant-realm ID token (payload.idToken, from Pulse) or come from a tenant-realm sign-in; an agent or spoke token alone is not a verified human",
      );
    }
    return { ...input, payload: { ...payload, requestedBy } };
  }

  async save(ctx, r, application) {
    await ctx.pool.query(`UPDATE requests SET application = $2, updated_at = now() WHERE id = $1`, [
      r.id,
      JSON.stringify(application),
    ]);
  }

  /** Approved request: secret, fleet PR, seed brief, CI PR. Recorded as mode `site-provision`; the poll finishes it. */
  async apply(r, ctx) {
    if (!this.github || !this.fleet.repo)
      throw new HttpError(503, 'site provisioning needs the GitHub App and FLEET_REPO');
    if (!this.secrets?.enabled)
      throw new HttpError(
        503,
        'site provisioning needs the secret provision path (SECRET_PROVISION_POLICY)',
      );
    const publisher = r.payload?.requestedBy;
    if (!publisher?.identity)
      throw new HttpError(
        422,
        'request carries no verified tenant human (payload.requestedBy); file it again from a signed-in tenant user',
      );
    const prior = r.application?.mode === 'site-provision' ? r.application : null;
    const application = prior
      ? { ...prior }
      : { mode: 'site-provision', openedAt: new Date(this.now()).toISOString() };

    // Plan the fleet change first: a spoke that already has the module (409) or fleet files without what the edit
    // needs (422) stop the request before anything is created.
    let plan = null;
    if (!application.fleet?.pr) {
      const hub = await this.github.getFile(this.fleet.repo, 'hub/values.yaml', this.fleet.base);
      const mods = await this.github.getFile(
        this.fleet.repo,
        `spokes/${r.slug}/modules.yaml`,
        this.fleet.base,
      );
      if (!hub || !mods)
        throw new HttpError(
          422,
          `fleet file ${hub ? `spokes/${r.slug}/modules.yaml` : 'hub/values.yaml'} not found`,
        );
      const domains = r.payload?.domains || [];
      let platform = null;
      if (domains.length) {
        if (this.cloudProvider !== 'azure')
          throw new HttpError(
            422,
            'domains: phase 2 on gcp (docs/runbooks/site-module.md section 8)',
          );
        // HTTP-01 needs the names on the edge before the listener exists; refuse with the records to create.
        const gaps = await customDomainDnsGaps(domains, this.edge, this.resolver);
        if (gaps.length)
          throw new HttpError(
            409,
            `custom domain DNS does not reach the edge yet; create ${gaps.map((g) => g.record).join('; ')} (unproxied, TTL 300), then approve the request again`,
          );
        platform = await this.github.getFile(
          this.fleet.repo,
          this.edge.platformValuesPath,
          this.fleet.base,
        );
      }
      plan = planSiteFleetChange({
        slug: r.slug,
        requestId: r.id,
        hubText: hub.text,
        modulesText: mods.text,
        publisher,
        org: this.org,
        domains,
        platformText: platform?.text ?? null,
        platformPath: this.edge.platformValuesPath,
      });
    }

    // 1. Cookie secret, once (a POST on an existing name is a no-op; the value never leaves Secret Manager).
    const name = `tenant--${r.slug}--${COOKIE_SECRET_KEY}`;
    const sec = await this.secrets.provision(
      r.slug,
      {
        name,
        kind: 'generate',
        bytes: 32,
        encoding: 'base64url',
        ticket: `request:${r.id}`,
        reason: 'site module oauth2-proxy cookie secret (module-optin site)',
      },
      API_PRINCIPAL,
    );
    application.secret = { name, created: sec.created, versionCount: sec.versionCount };

    // 2. The fleet PR.
    if (plan) {
      const pr = await this.github.openPullRequest({
        repo: this.fleet.repo,
        base: this.fleet.base,
        branch: `request/${r.slug}/${r.id}`,
        files: plan.files,
        title: `request(${r.slug}): site module (website provisioning) [${r.id.slice(0, 8)}]`,
        body: ctx.prBody(r, [
          `| Changes | ${plan.changes.join('; ')} |`,
          `| First publisher | ${publisher.identity} (${publisher.via}) |`,
          `| Cookie secret | ${name} (${sec.created ? 'created' : 'already present'}) |`,
          `| Content repo | ${plan.contentRepo} |`,
        ]),
        author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
      });
      application.fleet = {
        repo: this.fleet.repo,
        files: Object.keys(plan.files),
        changes: plan.changes,
        pr: { number: pr.number, url: pr.url, branch: pr.branch, sha: pr.sha },
      };
      application.contentRepo = plan.contentRepo;
      application.urls = plan.urls;
      application.docsBucket = plan.docsBucket;
      application.displayName = plan.displayName;
      await this.audit?.append({
        slug: r.slug,
        event: 'request.pr.opened',
        actor: 'control-api',
        subject: r.id,
        data: {
          mode: 'site-provision',
          repo: this.fleet.repo,
          files: application.fleet.files,
          pr: application.fleet.pr,
        },
      });
    }
    await this.save(ctx, r, application);

    // 3. Content repository: seed brief and CI PR (failures are recorded; the poll retries nothing silently).
    await this.seed(r, application);
    await this.ci(r, application);
    await this.save(ctx, r, application);
    if (this.chat?.enabled) {
      this.chat
        .post(
          `:globe_with_meridians: Website request \`${r.id.slice(0, 8)}\` (**${r.slug}**) approved by ${r.decidedBy}: fleet PR ${application.fleet.pr.url}; dev ${application.urls.dev} once it syncs.`,
          { request: r.id },
        )
        .catch(() => {});
    }
    return application;
  }

  async seed(r, application) {
    if (application.seed?.runnerId || application.seed?.skipped) return;
    const repo = application.contentRepo;
    try {
      if (!(await this.github.repoReachable(repo))) {
        application.seed = {
          error: `content repository ${repo} does not exist or the GitHub App is not installed on it`,
        };
        return;
      }
      if (await this.github.getFile(repo, 'site/site.yaml', 'main')) {
        application.seed = { skipped: 'site/site.yaml present' };
        return;
      }
      if (!this.runners?.enabled) {
        application.seed = {
          error: 'runners are not configured; seed site/ from docs/templates/site by hand',
        };
        return;
      }
      const title = r.payload.title || application.displayName || r.slug;
      const input = validateTenantRunnerInput(
        {
          title: `site: seed the website for ${r.slug}`,
          body: `Seeds \`site/\` from axle docs/templates/site for Control API request ${r.id} (module-optin site). The homepage stays absent: the site builder serves the shared "coming soon" landing until a tenant homepage is authored and published.`,
          reason: `module-optin site request ${r.id}`,
          ticket: `request:${r.id}`,
          task: { kind: 'edit', ops: seedOps({ title, description: r.payload.description }) },
        },
        {
          slug: r.slug,
          tenantPolicies: { [r.slug]: [{ repo, paths: ['site/**'], ops: ['write'] }] },
        },
      );
      const run = await this.runners.create(input, RUNNER_PRINCIPAL(r.id), {
        slug: r.slug,
        internalCreate: true,
      });
      application.seed = { runnerId: run.id, repo };
    } catch (err) {
      log.warn('site seed brief failed', { id: r.id, error: err.message });
      application.seed = { error: String(err.message).slice(0, 300) };
    }
  }

  async ci(r, application) {
    if (application.ci?.pr || application.ci?.skipped) return;
    const repo = application.contentRepo;
    try {
      const wf = await this.github.getFile(repo, PUBLISH_WORKFLOW_PATH, 'main');
      if (!wf) {
        application.ci = {
          error: `${repo} has no ${PUBLISH_WORKFLOW_PATH}; create it from the canary layout (docs/runbooks/pulse-tenant-content.md)`,
        };
        return;
      }
      if (workflowPublishesSite(wf.text)) {
        application.ci = { skipped: 'workflow already publishes the site' };
        return;
      }
      const owners = await this.github.getFile(repo, CODEOWNERS_PATH, 'main');
      const files = contentRepoStandardFiles({
        slug: r.slug,
        publishText: wf.text,
        codeownersText: owners?.text || '',
        cloudProvider: this.cloudProvider,
        siteBucketTemplate: this.siteBucketTemplate,
      });
      const variables =
        this.cloudProvider === 'azure' ? await this.azurePublishVariables(repo) : undefined;
      const pr = await this.github.openPullRequest({
        repo,
        base: 'main',
        branch: `request/site-ci/${r.id.slice(0, 8)}`,
        files,
        title: `ci: publish the site module (request ${r.id.slice(0, 8)})`,
        body: `Adds the site standard to the content repo for Control API request ${r.id} (module-optin site; axle docs/runbooks/site-module.md section 3): \`publish.yml\` runs on \`main\`, \`site-preview/${r.slug}\` and \`site-v*\` tags; the site step is the Brightwire content check; dev source publishes on every push to \`main\` (a merged PR updates dev) and on \`site-preview/${r.slug}\` (optional preview); production is only a \`site-v*\` tag from an approved site-publish; CODEOWNERS names @clean-casey on the override paths and \`.github/\`. The Control API merges this PR once its checks pass and its files are still the ones it generated.`,
        author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
      });
      application.ci = {
        repo,
        paths: Object.keys(files).sort(),
        pr: { number: pr.number, url: pr.url, branch: pr.branch, sha: pr.sha },
        content: bundleHash(files),
        ...(variables ? { variables } : {}),
      };
    } catch (err) {
      log.warn('site CI PR failed', { id: r.id, error: err.message });
      application.ci = { error: String(err.message).slice(0, 300) };
    }
  }

  /**
   * Azure: write the repository variables the generated azure/login step reads (AZURE_PUBLISH_VARIABLES) on the
   * content repo. Values the hub does not know, and a GitHub refusal (the App needs "Variables: write"), are
   * reported, not fatal: the publish job fails at login until a human sets them.
   */
  async azurePublishVariables(repo) {
    const out = { set: [], missing: [] };
    for (const [name, field] of Object.entries(AZURE_PUBLISH_VARIABLES)) {
      const value = String(this.contentPublisher[field] || '').trim();
      if (!value) {
        out.missing.push(name);
        continue;
      }
      try {
        await this.github.setRepositoryVariable(repo, name, value);
        out.set.push(name);
      } catch (err) {
        log.warn('content repo variable failed', { repo, name, error: err.message });
        out.error = `${name}: ${String(err.message).slice(0, 200)}`;
        break;
      }
    }
    if (!out.error) {
      for (const [name, field] of Object.entries(AZURE_OPTIONAL_PUBLISH_VARIABLES)) {
        const value = String(this.contentPublisher[field] || '').trim();
        if (!value) continue;
        try {
          await this.github.setRepositoryVariable(repo, name, value);
          out.set.push(name);
        } catch (err) {
          log.warn('content repo variable failed', { repo, name, error: err.message });
          out.error = `${name}: ${String(err.message).slice(0, 200)}`;
          break;
        }
      }
    }
    return out;
  }

  /** Merge the CI PR when green and unchanged since the Control API opened it. Returns true when merged. */
  async mergeCi(application) {
    const { repo, paths, pr } = application.ci;
    const meta = await this.github.pullRequest(repo, pr.number);
    if (meta.merged) return true;
    if (meta.state === 'closed') throw new Error(`CI PR #${pr.number} closed without merge`);
    const changed = await this.github.pullRequestFiles(repo, pr.number);
    const expected = paths || [];
    if (changed.length !== expected.length || expected.some((p) => !changed.includes(p))) {
      throw new Error(
        `CI PR #${pr.number} changes more than the generated site files; a human reviews it`,
      );
    }
    const headFiles = {};
    for (const path of expected) {
      const head = await this.github.getFile(repo, path, meta.headSha);
      if (!head)
        throw new Error(
          `CI PR #${pr.number} was edited after the Control API opened it; a human reviews it`,
        );
      headFiles[path] = head.text;
    }
    if (bundleHash(headFiles) !== application.ci.content)
      throw new Error(
        `CI PR #${pr.number} was edited after the Control API opened it; a human reviews it`,
      );
    const checks = await this.github.commitChecks(repo, meta.headSha);
    if (checks.pending || !checks.total) return false;
    if (checks.failed) throw new Error(`CI PR #${pr.number} checks failed (${checks.failed})`);
    const out = await landPullRequest(this.github, repo, pr.number, {
      method: 'squash',
      sha: meta.headSha,
      base: meta.baseRef,
    });
    // A queue accepts the pull request and merges it later. This returns false
    // until the pull request is actually merged; the next poll sees meta.merged.
    return out.merged === true;
  }

  /** Argo Application spoke-<slug>-site -> { sync, health, phase, verified }. */
  async argo(slug) {
    if (!this.kube) return { error: 'no Kubernetes client' };
    const app = await this.kube.getArgoApplication(this.argocdNamespace, `spoke-${slug}-site`);
    const sync = app?.status?.sync?.status || 'Unknown';
    const health = app?.status?.health?.status || 'Unknown';
    const phase = app?.status?.operationState?.phase || '';
    return {
      app: `spoke-${slug}-site`,
      sync,
      health,
      phase,
      verified:
        sync === 'Synced' && health === 'Healthy' && (phase === '' || phase === 'Succeeded'),
    };
  }

  /** One poll step for an approved site-provision request; returns true when the request changed state. */
  async poll(r, ctx) {
    const app = { ...(r.application || {}) };
    const at = new Date(this.now()).toISOString();
    const fail = async (reason) => {
      await this.save(ctx, r, app);
      const fresh = await ctx.get(r.id);
      await ctx.setState(fresh, 'needs-human', {
        note: `site provisioning: ${reason}`.slice(0, 1000),
        application: app,
        actor: 'control-api',
      });
      return true;
    };
    // Fleet PR.
    if (app.fleet?.pr && !app.fleet.mergedAt) {
      const st = await this.github.pullRequestState(this.fleet.repo, app.fleet.pr.number);
      if (st.state === 'closed' && !st.merged) {
        const fresh = await ctx.get(r.id);
        await ctx.setState(fresh, 'rejected', {
          note: `fleet PR #${app.fleet.pr.number} closed without merge`,
          actor: 'control-api',
        });
        return true;
      }
      if (st.merged)
        app.fleet = {
          ...app.fleet,
          mergedAt: st.mergedAt || at,
          mergeCommit: st.mergeCommit || null,
        };
    }
    // Seed brief -> its PR -> merged.
    if (app.seed?.error) return fail(`seed: ${app.seed.error}`);
    if (app.seed?.runnerId && !app.seed.mergedAt) {
      const run = await this.runners?.get(app.seed.runnerId);
      if (run && TERMINAL_RUNNER.includes(run.status))
        return fail(`seed runner ${run.id.slice(0, 8)} ${run.status}: ${run.result?.error || ''}`);
      if (run?.pr?.number) {
        app.seed.pr = { number: run.pr.number, url: run.pr.url };
        const st = await this.github.pullRequestState(app.seed.repo, run.pr.number);
        if (st.merged) app.seed.mergedAt = st.mergedAt || at;
        else if (st.state === 'closed')
          return fail(`seed PR #${run.pr.number} closed without merge`);
      }
    }
    // CI PR: merged by the Control API when green.
    if (app.ci?.error) return fail(`CI: ${app.ci.error}`);
    if (app.ci?.pr && !app.ci.mergedAt) {
      try {
        if (await this.mergeCi(app)) app.ci.mergedAt = at;
      } catch (err) {
        return fail(err.message);
      }
    }
    const seeded = Boolean(app.seed?.skipped || app.seed?.mergedAt);
    const ciDone = Boolean(app.ci?.skipped || app.ci?.mergedAt);
    // Rollout: Argo and the verify hook, after the fleet merge.
    if (app.fleet?.mergedAt) {
      try {
        app.argo = { ...(await this.argo(r.slug)), checkedAt: at };
      } catch (err) {
        app.argo = { error: String(err.message).slice(0, 200), checkedAt: at };
      }
      if (app.argo.verified && seeded && ciDone) {
        app.verifiedAt = at;
        await this.save(ctx, r, app);
        const fresh = await ctx.get(r.id);
        const u = app.urls || {};
        await ctx.setState(fresh, 'applied', {
          note: `website live: dev ${u.dev} (tenant sign-in), prod ${u.prod} (noindex placeholder until the first site-publish), Pulse ${u.pulse}`,
          application: app,
          actor: 'control-api',
        });
        if (this.chat?.enabled)
          this.chat
            .post(
              `:white_check_mark: Website \`${r.id.slice(0, 8)}\` (**${r.slug}**) live: dev ${u.dev}, prod ${u.prod}, Pulse ${u.pulse}.`,
              { request: r.id },
            )
            .catch(() => {});
        return true;
      }
      if (this.now() - Date.parse(app.fleet.mergedAt) > this.timeoutMinutes * 60_000) {
        const missing = [
          !app.argo.verified &&
            `Argo ${app.argo.app || ''} ${app.argo.sync || ''}/${app.argo.health || ''} ${app.argo.phase || app.argo.error || ''}`.trim(),
          !seeded && 'seed PR not merged',
          !ciDone && 'CI PR not merged',
        ].filter(Boolean);
        return fail(
          `not verified ${this.timeoutMinutes} min after the fleet merge: ${missing.join('; ')}`,
        );
      }
    }
    await this.save(ctx, r, app);
    return false;
  }
}

function sha256(s) {
  return createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function bundleHash(files) {
  const keys = Object.keys(files).sort();
  return sha256(keys.map((k) => `${k}\0${files[k]}`).join('\0'));
}

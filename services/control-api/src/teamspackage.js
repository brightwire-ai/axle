// teamspackage.js — build a spoke's Microsoft Teams app package on demand (docs/plan/pulse-teams-package-plan.md 2.2).
//
// GET /api/tenants/:slug/teams/package merges three inputs into manifest.json and zips it with the two icons:
//   - the template baked into this image (templates/teams-app: manifest shape, supportsChannelFeatures tier1, RSC
//     permissions, icons);
//   - the tenant's fleet file `spokes/<slug>/teams-app.yaml` (version, names, descriptions, accent colour, extra
//     valid domains, and `appId` when the org catalog app predates this and its id differs from the bot id), read through the GitHub App at the fleet head commit, which the response reports;
//   - the bot app id from `tenant--<slug>--TENANT_MSTEAMS_APP_ID` (botId and webApplicationInfo; also the manifest
//     id unless the fleet file sets appId).
// Hub mode (plan unit A11, PRD D9): for the hub slug the fleet file is `hub/teams-app.yaml`, the bot app id is the hub
// bot's `platform--hub-msteams--APP_ID` (Terraform modules/entra output hub_teams_manifest_inputs.botId), and the hub
// hostname (HUB_HOSTNAME, the bot's messaging endpoint host) is added to validDomains. Download as on spokes.
// Nothing is stored: the zip is built per request, so there is no stale copy anywhere. A full build is audited as
// `teams.package.built` with its sha256; a later build of the same version with different bytes (the template
// changed but the fleet version did not) answers 409 so a changed package never ships under an old number.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { HttpError } from './http.js';
import { parseYaml } from './miniyaml.js';
import { buildZip } from './zip.js';

const TEMPLATE_DIR = new URL('../templates/teams-app/', import.meta.url);
const GUID_RE = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DOMAIN_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const LIMITS = Object.freeze({ nameShort: 30, nameFull: 100, descShort: 80, descFull: 4000 });
export const BUILT_EVENT = 'teams.package.built';

/** The fleet file path for a tenant. */
export const fleetPath = (slug) => `spokes/${slug}/teams-app.yaml`;
/** The fleet file path for the hub's own Teams app (hub mode). */
export const HUB_FLEET_PATH = 'hub/teams-app.yaml';
export const HUB_APP_ID_SECRET = 'platform--hub-msteams--APP_ID';

/** Read the template once: { manifest (object), icons: { 'color.png': Buffer, 'outline.png': Buffer } }. */
export function loadTemplate(dir = TEMPLATE_DIR) {
  const read = (n) => readFileSync(new URL(n, dir));
  return {
    manifest: JSON.parse(read('manifest.json').toString('utf8')),
    icons: { 'color.png': read('color.png'), 'outline.png': read('outline.png') },
  };
}

/** Validate the parsed fleet file; returns the normalised settings or throws 422 with every problem found. */
export function validateSettings(doc) {
  const errors = [];
  const str = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
  const version = str(doc?.version);
  if (!SEMVER_RE.test(version)) errors.push('version must be MAJOR.MINOR.PATCH');
  const field = (label, v, max) => {
    const s = str(v);
    if (!s) errors.push(`${label} is required`);
    else if (s.length > max) errors.push(`${label} is longer than ${max} characters`);
    return s;
  };
  const nameShort = field('name.short', doc?.name?.short, LIMITS.nameShort);
  const nameFull = field('name.full', doc?.name?.full ?? doc?.name?.short, LIMITS.nameFull);
  const descShort = field('description.short', doc?.description?.short, LIMITS.descShort);
  const descFull = field('description.full', doc?.description?.full, LIMITS.descFull);
  const accentColor = doc?.accentColor === undefined ? '' : str(doc.accentColor);
  if (accentColor && !COLOR_RE.test(accentColor)) errors.push('accentColor must be #RRGGBB');
  const icons = doc?.icons === undefined ? 'default' : str(doc.icons);
  if (icons !== 'default') errors.push('icons: only "default" is supported');
  const validDomains = doc?.validDomains === undefined ? [] : doc.validDomains;
  if (!Array.isArray(validDomains) || validDomains.some((d) => !DOMAIN_RE.test(String(d))))
    errors.push('validDomains must be a list of host names');
  const appId = doc?.appId === undefined ? '' : str(doc.appId);
  if (appId && !GUID_RE.test(appId))
    errors.push('appId must be a GUID (the Teams app id shown in the admin center)');
  if (errors.length) throw new HttpError(422, 'invalid_manifest', { errors });
  return {
    version,
    nameShort,
    nameFull,
    descShort,
    descFull,
    accentColor,
    appId,
    validDomains: validDomains.map(String),
  };
}

/** Merge template + settings + bot app id into manifest.json (object). Pure. */
export function renderManifest(template, settings, appId) {
  if (!GUID_RE.test(String(appId || '')))
    throw new HttpError(422, 'invalid_manifest', {
      errors: ['the bot app id secret is not a GUID'],
    });
  const m = structuredClone(template);
  m.version = settings.version;
  m.id = settings.appId || appId;
  m.name = { short: settings.nameShort, full: settings.nameFull };
  m.description = { short: settings.descShort, full: settings.descFull };
  if (settings.accentColor) m.accentColor = settings.accentColor;
  m.bots = (m.bots || []).map((b) => ({ ...b, botId: appId }));
  m.webApplicationInfo = { ...m.webApplicationInfo, id: appId, resource: `api://botid-${appId}` };
  m.validDomains = [...new Set([...(m.validDomains || []), ...settings.validDomains])];
  if (m.supportsChannelFeatures !== 'tier1')
    throw new Error('Teams template lost supportsChannelFeatures: tier1');
  return m;
}

export class TeamsPackage {
  /** fleet: { repo, base }. hub: { slug, hostname } for hub mode. github.headSha/getFile, gcp.accessSecretValue, audit.append/list. */
  constructor({
    github = null,
    gcp = null,
    audit = null,
    fleet = {},
    template = null,
    hub = {},
  } = {}) {
    this.github = github;
    this.gcp = gcp;
    this.audit = audit;
    this.fleet = { repo: fleet.repo || '', base: fleet.base || 'main' };
    this.template = template;
    this.hub = { slug: hub?.slug || 'hub', hostname: String(hub?.hostname || '').toLowerCase() };
  }

  /**
   * Whether the gateway will answer /api/messages. A downloadable package is not a commissioned channel (#1229).
   * Missing or unreadable values are "not ready", not a failed build.
   */
  async channelState(slug, sha) {
    const hub = slug === this.hub.slug;
    const path = hub ? 'hub/values.yaml' : `spokes/${slug}/values.yaml`;
    const notice = hub
      ? 'This package can be downloaded, but hub chat is not Teams. Set chat.provider to teams with the team and channel ids, re-render, and confirm an unsigned POST to /api/messages returns 401 before installing the app.'
      : 'This package can be downloaded, but the spoke gateway has no Teams channel. Set the tenant teams answer, re-render, and confirm gateway.channels.msteams is enabled before installing the app.';
    let file = null;
    try {
      file = await this.github.getFile(this.fleet.repo, path, sha);
    } catch {
      file = null;
    }
    if (!file?.text) return { channelReady: false, channelNotice: notice };
    let doc;
    try {
      doc = parseYaml(file.text);
    } catch {
      return { channelReady: false, channelNotice: notice };
    }
    const ready = hub
      ? doc?.controlApi?.chat?.provider === 'teams'
      : doc?.gateway?.channels?.msteams?.enabled === true;
    return ready ? { channelReady: true } : { channelReady: false, channelNotice: notice };
  }

  /** Fleet file, bot app id secret and extra valid domains for a slug: the hub's own app, or a spoke's. */
  source(slug) {
    if (slug === this.hub.slug) {
      return {
        path: HUB_FLEET_PATH,
        secret: HUB_APP_ID_SECRET,
        domains: this.hub.hostname ? [this.hub.hostname] : [],
      };
    }
    return { path: fleetPath(slug), secret: `tenant--${slug}--TENANT_MSTEAMS_APP_ID`, domains: [] };
  }

  get enabled() {
    return Boolean(this.github && this.gcp && this.fleet.repo);
  }

  /**
   * Build the package. meta=true omits the zip and writes no audit record. Returns
   * {configured:false, reason} or {configured:true, version, filename, sourceSha, sha256, size, appName, appId, zipBase64?}.
   */
  async build(slug, { meta = false, actor = '', onBehalfOf = '' } = {}) {
    const src = this.source(slug);
    const sourceSha = await this.github.headSha(this.fleet.repo, this.fleet.base);
    const file = await this.github.getFile(this.fleet.repo, src.path, sourceSha);
    if (!file) return { configured: false, reason: 'no_fleet_file' };
    const appId = String((await this.gcp.accessSecretValue(src.secret)) || '').trim();
    if (!appId) return { configured: false, reason: 'no_app_id' };

    let doc;
    try {
      doc = parseYaml(file.text);
    } catch (err) {
      throw new HttpError(422, 'invalid_manifest', { errors: [`${src.path}: ${err.message}`] });
    }
    const settings = validateSettings(doc);
    if (src.domains.length)
      settings.validDomains = [...new Set([...src.domains, ...settings.validDomains])];
    this.template ||= loadTemplate();
    const manifest = renderManifest(this.template.manifest, settings, appId);
    const zip = buildZip([
      {
        name: 'manifest.json',
        data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
      },
      { name: 'color.png', data: this.template.icons['color.png'] },
      { name: 'outline.png', data: this.template.icons['outline.png'] },
    ]);
    const sha256 = createHash('sha256').update(zip).digest('hex');

    const prior = (await this.audit?.list(slug, { event: BUILT_EVENT, limit: 200 }))?.find(
      (e) => e.data?.version === settings.version,
    );
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (prior && prior.data?.sha256 && prior.data.sha256 !== sha256) {
      throw new HttpError(409, 'version_bump_required', {
        version: settings.version,
        message: `The package for version ${settings.version} changed since it was first built. Raise version in ${src.path}.`,
      });
    }

    const out = {
      configured: true,
      version: settings.version,
      filename: `${slug}-teams-${settings.version}.zip`,
      sourceSha,
      sha256,
      size: zip.length,
      appName: manifest.name.short,
      appId: manifest.id,
      botId: appId,
      ...(await this.channelState(slug, sourceSha)),
    };
    if (meta) return out;
    await this.audit?.append({
      slug,
      event: BUILT_EVENT,
      actor,
      subject: out.filename,
      data: {
        version: out.version,
        sourceSha,
        sha256,
        size: out.size,
        ...(onBehalfOf ? { onBehalfOf } : {}),
      },
    });
    return { ...out, zipBase64: zip.toString('base64') };
  }
}

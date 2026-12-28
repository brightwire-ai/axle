#!/usr/bin/env bash
# provision-spoke.sh <slug> [--display "<Tenant Name>"] [--profile standard|lite|regulated] [--budget <usd>]
#                    [--reference <slug>] [--microsoft-sso] [--commit] [--provider gcp|azure]
#                    [--tf-outputs <terraform output -json file>]
#
# Renders the fleet-repo files that provision a migrated tenant on Axle, from the legacy inventory
# (${MIGRATE_HOME}/<slug>/inventory/latest/inventory.json) and the conversion output
# (${MIGRATE_HOME}/<slug>/converted/values-fragment.yaml), using the reference spoke's files as the
# template (default: the roster's canary, roster.yaml `canary`; since ADR-007 that is the hub's demo tenant, so
# provisioning resets that spoke's own channel, secrets.extra and pin overrides, see the guide section 7):
#
#   spokes/<slug>/values.yaml            tenant block, hostname <slug>.<domain>, budgets/maxPersonas from
#                                        the roster size, channel flags, secrets.extra (bot-token env
#                                        names), chat completions enabled for the recall test,
#                                        hubAgentIdentity declared with the kill switch on (no credential)
#   spokes/<slug>/modules.yaml           opt-ins for the legacy modules that exist as Axle modules
#                                        (versions.yaml modules.*), hostnames <slug>-<prefix>.<domain>;
#                                        legacy modules without an Axle module are listed as comments
#   spokes/<slug>/pulse-values.yaml      realm client-<slug>, tenant buckets, service URLs of the
#                                        opted-in modules
#   spokes/<slug>/egress-allowlist.yaml  copied from the reference
#   roster.yaml, bootstrap/values/axle-argocd-bootstrap.yaml (tenants), hub/values.yaml
#   (controlApi.tenants, tenantRealms with the module clients, governedGateway.tenants,
#   mcp.servers.<server>.tenants)        entries appended when missing (idempotent)
#
# It also writes ${MIGRATE_HOME}/<slug>/converted/provision-<slug>.md: the Secret Manager names the
# tenant needs (create/mint list vs copy list for secrets-copy.sh), the Terraform change
# (tenant_slugs, needs-apply PR, not applied here), and the order of operations.
#
# Microsoft tenants: with --microsoft-sso, or when hub/values.yaml already brokers Microsoft for the realm
# (tenantRealms[<slug>].identityProviders providerId microsoft), the twenty entry gets Twenty's "Continue with
# Microsoft" block (twenty.auth.microsoft + AUTH_MICROSOFT_APIS_CALLBACK_URL; modules/twenty/README.md
# "Sign-in methods", Microsoft spoke checklist) and the summary lists the Entra app and the two secrets. Without
# it, a Microsoft block copied from the reference spoke is dropped (each tenant has its own Entra app).
#
# --provider azure (default $AXLE_CLOUD_PROVIDER; plan unit A12) renders the Azure keys from the Terraform outputs of
# the installation (`terraform output -json > outputs.json` in the Azure env, passed as --tf-outputs): cloud.provider
# and secrets.provider azure; tenant.azure.clientId / pulseClientId = identity_client_ids["<slug>/sidecar"] /
# ["<slug>/pulse"]; secrets.azure.{vaultUrl, tenantId, clientId} = tenant_key_vault_uris[<slug>], tenant_id,
# identity_client_ids["<slug>/external-secrets"]; each module entry's tenant.azure.clientId =
# identity_client_ids["<slug>/module-<name>"]; sidecar.backupBucket and the Pulse buckets as
# az://<storage_account_name>/<tenant_container_names[<slug>][<purpose>]>; no tenant.gsaEmail. The summary
# names Key Vault (A1 names), Flexible Server and the Azure Terraform steps. It refuses when the outputs do not
# carry the slug (tenant_slugs not applied yet).
#
# Nothing is pushed. --commit stages and commits on branch migrate/<slug>-provision in FLEET_DIR and
# prints the `gh pr create` command; CI (yamllint, structure check) and review happen in the PR.
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
DISPLAY=""; PROFILE="standard"; BUDGET=""; REF=""; COMMIT=0; MSSSO=0; TFOUT=""
while [ $# -gt 0 ]; do case "$1" in
  --display) DISPLAY="$2"; shift 2 ;;
  --profile) PROFILE="$2"; shift 2 ;;
  --budget) BUDGET="$2"; shift 2 ;;
  --reference) REF="$2"; shift 2 ;;
  --microsoft-sso) MSSSO=1; shift ;;
  --commit) COMMIT=1; shift ;;
  --provider) set_provider "$2"; shift 2 ;;
  --tf-outputs) TFOUT="$2"; shift 2 ;;
  *) die "unknown flag $1" ;;
esac; done
need python3 git
[ -d "$FLEET_DIR/spokes" ] || die "FLEET_DIR=$FLEET_DIR is not a fleet checkout"
if [ "$PROVIDER" = azure ]; then [ -f "$TFOUT" ] || die "--provider azure needs --tf-outputs <terraform output -json file>"; PROJECT_ID=""; else PROJECT_ID=$(axle_project); fi
INVJ="$(latest_dir inventory)/inventory.json"; [ -f "$INVJ" ] || die "no inventory for $SLUG (run inventory.sh)"
FRAG="$WORK/converted/values-fragment.yaml"; [ -f "$FRAG" ] || warn "no values-fragment.yaml (run convert-overlay.py); channel flags and secrets.extra will be defaults"
[ -n "$REF" ] || REF=$(python3 -c "import yaml,sys; print(yaml.safe_load(open('$FLEET_DIR/roster.yaml'))['canary'])")
[ -d "$FLEET_DIR/spokes/$REF" ] || die "reference spoke $REF has no directory"
[ -n "$DISPLAY" ] || DISPLAY=$(python3 -c "import re; s='$SLUG'; print(' '.join(w.capitalize() for w in s.split('-')))")
step "provisioning files for '$SLUG' (display '$DISPLAY', profile $PROFILE, reference $REF) in $FLEET_DIR"

python3 - "$SLUG" "$DISPLAY" "$PROFILE" "$BUDGET" "$REF" "$FLEET_DIR" "$INVJ" "$FRAG" "$WORK/converted" "$AXLE_DOMAIN" "$PROJECT_ID" "$MSSSO" "$PROVIDER" "$TFOUT" <<'PY'
import json, os, re, sys, yaml
slug, display, profile, budget, ref, fleet, invj, frag, outdir, domain, project, mssso, provider, tfout = sys.argv[1:15]
azure = provider == 'azure'
az = {}
if azure:
    tf = {k: (v.get('value') if isinstance(v, dict) and 'value' in v else v) for k, v in json.load(open(tfout)).items()}
    ids = tf.get('identity_client_ids') or {}
    containers = (tf.get('tenant_container_names') or {}).get(slug) or {}
    missing = [k for k in (f'{slug}/sidecar', f'{slug}/pulse', f'{slug}/external-secrets') if not ids.get(k)]
    if missing or not containers or not (tf.get('tenant_key_vault_uris') or {}).get(slug) or not tf.get('storage_account_name'):
        raise SystemExit(f"Terraform outputs carry no {slug} identities/containers/vault ({', '.join(missing) or 'containers or vault'}): "
                         f"add {slug} to tenant_slugs in the Azure env and apply first")
    az = {'ids': ids, 'containers': containers, 'account': tf['storage_account_name'], 'tenant_id': tf.get('tenant_id') or '',
          'vault': tf['tenant_key_vault_uris'][slug], 'vault_name': (tf.get('tenant_key_vault_names') or {}).get(slug, '')}
def bucket(purpose):
    if azure:
        return f"az://{az['account']}/{az['containers'].get(purpose) or f'{slug}-{purpose}'}"
    return f'{project}-{slug}-{purpose}'

class Dumper(yaml.SafeDumper):  # indent sequences under their key (yamllint default indentation rule)
    def increase_indent(self, flow=False, indentless=False):
        return super().increase_indent(flow, False)
def dump(d):
    return yaml.dump(d, Dumper=Dumper, sort_keys=False, width=110, allow_unicode=True)
inv = json.load(open(invj))
fragment = yaml.safe_load(open(frag)) if os.path.exists(frag) else {}
os.makedirs(outdir, exist_ok=True)
spoke = os.path.join(fleet, 'spokes', slug); os.makedirs(spoke, exist_ok=True)
refdir = os.path.join(fleet, 'spokes', ref)
versions = yaml.safe_load(open(os.path.join(fleet, 'versions.yaml')))
axle_modules = set((versions.get('modules') or {}).keys())
notes = []

def from_ref(name):
    with open(os.path.join(refdir, name)) as f:
        s = f.read()
    return re.sub(rf'\b{re.escape(ref)}\b', slug, s)

def set_key(text, path, value, comment=None):
    """Set a scalar at a dotted path in a YAML text by re-serialising only that subtree is unsafe;
    instead load, set, dump the whole file but keep the reference header comments."""
    return text

# ---- values.yaml: load the reference structure, set tenant fields, dump with a header ------------------
v = yaml.safe_load(from_ref('values.yaml'))
if not domain:
    domain = v['tenant']['hostname'].split('.', 1)[1]
v['slug'] = slug
v['profile'] = profile
v['tenant'] = dict(v.get('tenant', {}), displayName=display, hostname=f'{slug}.{domain}', gsaEmail=f'tenant-{slug}@{project}.iam.gserviceaccount.com')
if azure:
    v['tenant'].pop('gsaEmail', None)
    v['tenant']['azure'] = {'clientId': az['ids'][f'{slug}/sidecar'], 'pulseClientId': az['ids'][f'{slug}/pulse']}
    v.setdefault('cloud', {})['provider'] = 'azure'
    sec0 = v.setdefault('secrets', {})
    sec0['provider'] = 'azure'
    sec0['azure'] = {'vaultUrl': az['vault'], 'tenantId': az['tenant_id'], 'clientId': az['ids'][f'{slug}/external-secrets']}
    for k in ('projectId', 'cluster'):
        sec0.pop(k, None)
g = v.setdefault('gateway', {})
fg = (fragment.get('gateway') or {})
ch = fg.get('channels') or {}
g['channels'] = {'mattermost': {'enabled': bool((ch.get('mattermost') or {}).get('enabled')), 'replyToMode': (ch.get('mattermost') or {}).get('replyToMode', 'all'), 'streaming': False},
                 'msteams': {'enabled': bool((ch.get('msteams') or {}).get('enabled'))}}
if g['channels']['mattermost']['enabled'] and 'mattermost' not in axle_modules:
    notes.append('mattermost channel is enabled in the legacy base but the tenant Mattermost module is not in versions.yaml yet; the flag is rendered false until the module exists')
    g['channels']['mattermost']['enabled'] = False
if g['channels']['msteams']['enabled']:
    notes.append('msteams channel enabled: needs the Teams webhook path on the edge (open dependency)')
bco = g.setdefault('baseConfigOverrides', {}) or {}
bco.setdefault('gateway', {}).setdefault('http', {}).setdefault('endpoints', {})['chatCompletions'] = {'enabled': True}
g['baseConfigOverrides'] = bco
personas = len(inv.get('personas') or []) or 1
b = v.setdefault('budgets', {})
b['maxPersonas'] = max(personas + 2, 5)
if budget:
    b['monthlyUsd'] = int(budget)
extra = sorted(set(((fragment.get('secrets') or {}).get('extra') or [])))
sec = v.setdefault('secrets', {})
if extra:
    sec['extra'] = extra
    # The chart syncs secrets.extra into the gateway-tokens Secret but only exposes the three platform
    # tokens as env; the ${ENV} placeholders in the overlay need gateway.extraEnv (otherwise the
    # gateway boots with "Missing env var TENANT_*_BOT_TOKEN").
    gw_env = v.setdefault('gateway', {}).setdefault('extraEnv', [])
    have = {e.get('name') for e in gw_env if isinstance(e, dict)}
    for x in extra:
        if x not in have:
            gw_env.append({'name': x, 'valueFrom': {'secretKeyRef': {'name': 'gateway-tokens', 'key': x}}})
sc = v.setdefault('sidecar', {})
sc['backupBucket'] = bucket('backups')
# Spoke wiki (docs/runbooks/spoke-wiki.md): on by default for every spoke; the content repository follows the
# reference spoke's naming (<org>/<slug>-content). The customer decides scribe/reviewer personas (two different
# personas; `main` until they do). The Control API allowlists the repo per tenant (hub/values.yaml runners).
refwiki = v.get('wiki') or {}
v['wiki'] = {'enabled': True,
             'repo': str(refwiki.get('repo') or f'brightwire-ai/{ref}-content').replace(ref, slug),
             'scribe': 'main', 'reviewer': 'main'}
notes.append(f"wiki enabled by default (wiki.repo {v['wiki']['repo']}): the customer picks wiki.scribe / wiki.reviewer (two different personas); create the content repo `wiki/` from axle docs/templates/spoke-wiki and the publish step (docs/runbooks/spoke-wiki.md)")
# D4.3 declareIdentity: state declared, kill switch on. Fleet values carry only those two fields.
# Commissioning is a later config change (state ready, killSwitch false). There is no separate credential.
v['hubAgentIdentity'] = {'state': 'declared', 'killSwitch': True}
notes.append(f"hub agent identity hub-agent-{slug} declared with the kill switch on (docs/runbooks/hub-agent-identity.md); commissioning is config, and no credential is written")
v.setdefault('pulse', {})
header = (f'# Spoke {slug} (migrated from the legacy platform; generated by axle/tools/migrate/provision-spoke.sh\n'
          f'# from the read-only inventory and the converted overlay, reference spoke {ref}). Keys follow the\n'
          f'# axle-spoke chart contract. Bot tokens for the channel accounts are synced from Secret Manager\n'
          f'# tenant--{slug}--TENANT_*_BOT_TOKEN through secrets.extra into gateway-tokens and referenced\n'
          f'# as ${{ENV}} placeholders from the tenant overlay.\n')
with open(os.path.join(spoke, 'values.yaml'), 'w') as f:
    f.write(header + dump(v))

# ---- modules.yaml -------------------------------------------------------------------------------------
refmods = yaml.safe_load(from_ref('modules.yaml')) or {}
ref_entries = {m['name']: m for m in (refmods.get('modules') or [])}
legacy_running = {d['name'] for d in (inv.get('modules', {}).get('running') or [])}
legacy_map = {'planka': ['planka'], 'twenty': ['twenty-crm', 'twenty-server'], 'mattermost': ['mattermost'], 'open-webui': ['openwebui'],
              'rag-api': ['rag-api'], 'akaunting': ['akaunting'], 'docs': ['docs', 'docs-public'], 'ghost': ['ghost', 'ghost-prod'],
              'documenso': ['documenso'], 'filemanager': ['filemanager-backend']}
prefix = {'planka': 'boards', 'twenty': 'crm', 'mattermost': 'threads', 'open-webui': 'chat', 'rag-api': 'rag', 'akaunting': 'books', 'docs': 'docs', 'ghost': 'site', 'documenso': 'sign', 'filemanager': 'files'}
entries, pending = [], []

# Microsoft sign-in (modules/twenty/README.md "Sign-in methods"): the flag, or a realm that already brokers Microsoft.
def realm_brokers_microsoft():
    hub_doc = yaml.safe_load(open(os.path.join(fleet, 'hub', 'values.yaml'))) or {}
    realms = (((hub_doc.get('keycloak') or {}).get('realmBootstrap') or {}).get('tenantRealms')) or []
    for r in realms:
        if isinstance(r, dict) and r.get('slug') == slug:
            return any(isinstance(i, dict) and i.get('providerId') == 'microsoft' and i.get('enabled', True) is not False
                       for i in (r.get('identityProviders') or []))
    return False
microsoft = mssso == '1' or realm_brokers_microsoft()

TWENTY_ENV_PREFIXES = ('AUTH_MICROSOFT_', 'AUTH_GOOGLE_')
def strip_twenty_signin(values):
    """Drop Twenty sign-in settings from a non-twenty entry copied from the reference."""
    if isinstance(values.get('auth'), dict) and any(k in values['auth'] for k in ('microsoft', 'google')):
        values.pop('auth'); return True
    return False

def twenty_microsoft(e, on):
    """Set or drop the Twenty Microsoft block on the twenty entry (never on another module)."""
    v = e.setdefault('values', {})
    v.pop('auth', None)  # the chart reads twenty.auth only
    t = v.setdefault('twenty', {}) or {}
    v['twenty'] = t
    auth = t.setdefault('auth', {}) or {}
    t['auth'] = auth
    env = [x for x in (t.get('extraEnv') or []) if not (isinstance(x, dict) and x.get('name') == 'AUTH_MICROSOFT_APIS_CALLBACK_URL')]
    if on:
        auth['microsoft'] = {'enabled': True, 'clientIdKey': 'TWENTY_MICROSOFT_CLIENT_ID', 'clientSecretKey': 'TWENTY_MICROSOFT_CLIENT_SECRET'}
        env.append({'name': 'AUTH_MICROSOFT_APIS_CALLBACK_URL', 'value': f"https://{v['module']['hostname']}/auth/microsoft-apis/get-access-token"})
    else:
        auth.pop('microsoft', None)
    if env: t['extraEnv'] = env
    else: t.pop('extraEnv', None)
    if not auth: t.pop('auth')
    if not t: v.pop('twenty')
for mod, legacy_names in legacy_map.items():
    if not any(n in legacy_running for n in legacy_names):
        continue
    if mod in axle_modules:
        e = ref_entries.get(mod) or {'name': mod, 'enabled': True, 'values': {}}
        e = json.loads(json.dumps(e).replace(ref, slug))
        e['name'] = mod; e['enabled'] = True
        e.setdefault('values', {}).setdefault('module', {})['hostname'] = f'{slug}-{prefix[mod]}.{domain}'
        if azure:
            mid = az['ids'].get(f'{slug}/module-{mod}')
            if mid:
                e['values'].setdefault('tenant', {})['azure'] = {'clientId': mid}
            else:
                notes.append(f'{mod}: no Terraform identity {slug}/module-{mod} (tenant_module_names); the module uses tenant.azure.clientId of the spoke values')
        if mod == 'twenty':
            twenty_microsoft(e, microsoft)
        elif strip_twenty_signin(e['values']):
            notes.append(f'{mod}: dropped an auth.<provider> block copied from {ref}; Twenty sign-in belongs under the twenty entry')
        entries.append(e)
    else:
        pending.append(mod)
lines = [f'# Module opt-ins for spoke {slug} (PRD 14.2 M2), generated from the legacy inventory: only modules that',
         '# exist in versions.yaml are opted in. Hostnames use <slug>-<prefix>.<domain> (single-level wildcard cert).']
if pending:
    lines.append('# Legacy modules running for this tenant with no Axle module yet (open dependencies; data stays on legacy):')
    for p in pending:
        lines.append(f'#   - {p}   (hostname when available: {slug}-{prefix.get(p, p)}.{domain})')
with open(os.path.join(spoke, 'modules.yaml'), 'w') as f:
    f.write('\n'.join(lines) + '\n' + dump({'modules': entries}))

# ---- pulse-values.yaml --------------------------------------------------------------------------------
p = yaml.safe_load(from_ref('pulse-values.yaml'))
pc = p.setdefault('pulse', {})
pc['hostname'] = f'{slug}-pulse.{domain}'
cfg = pc.setdefault('config', {})
cfg['realm'] = f'client-{slug}'
for k, purpose in (('dashboardsBucket', 'dashboards'), ('datasetsBucket', 'datasets'), ('docsBucket', 'docs')):
    cfg[k] = bucket(purpose)
urls = {}
for e in entries:
    key = {'planka': 'boards', 'twenty': 'crm', 'mattermost': 'threads', 'open-webui': 'chat'}.get(e['name'])
    if key:
        urls[key] = f"https://{e['values']['module']['hostname']}"
cfg['serviceUrls'] = urls
with open(os.path.join(spoke, 'pulse-values.yaml'), 'w') as f:
    f.write(f'# Pulse runtime config for spoke {slug} (PRD 22.1); framework image pinned once per hub. Generated by provision-spoke.sh.\n')
    f.write(dump(p))
with open(os.path.join(spoke, 'egress-allowlist.yaml'), 'w') as f:
    f.write(from_ref('egress-allowlist.yaml'))

# ---- roster, bootstrap tenants, hub values (append when missing) -------------------------------------
def insert_after_list(path, key_re, item_lines, present_re):
    s = open(path).read()
    if re.search(present_re, s, re.M):
        return False
    lines = s.split('\n')
    for i, l in enumerate(lines):
        m = re.match(key_re, l)
        if not m:
            continue
        indent = len(m.group(1))
        j = i + 1
        while j < len(lines) and (lines[j].strip() == '' or lines[j].startswith(' ' * (indent + 1)) or lines[j].lstrip().startswith('#') and lines[j].startswith(' ' * (indent + 1))):
            j += 1
        # back up over trailing blank lines
        k = j
        while k > i + 1 and lines[k - 1].strip() == '':
            k -= 1
        lines[k:k] = [(' ' * (indent + 2)) + x if x else x for x in item_lines]
        open(path, 'w').write('\n'.join(lines))
        return True
    raise SystemExit(f'key {key_re} not found in {path}')

changed = []
if insert_after_list(os.path.join(fleet, 'roster.yaml'), r'^(\s*)order:\s*$', [f'- {slug}'], rf'^\s*-\s*{re.escape(slug)}\s*$'):
    changed.append('roster.yaml order')
boot = os.path.join(fleet, 'bootstrap', 'values', 'axle-argocd-bootstrap.yaml')
if insert_after_list(boot, r'^(\s*)tenants:\s*$', [f'- slug: {slug}', f'  description: {display} (migrated tenant)'], rf'^\s*-\s*slug:\s*{re.escape(slug)}\s*$'):
    changed.append('bootstrap tenants')
hub = os.path.join(fleet, 'hub', 'values.yaml')
if insert_after_list(hub, r'^(\s*)tenants:\s*$', [f'- slug: {slug}', f'  profile: {profile}', f'  displayName: {display}', '  packName: spoke-base', '  packVersion: 0.0.0-dev'], rf'^\s*-\s*slug:\s*{re.escape(slug)}\s*$'):
    changed.append('hub controlApi.tenants')
realm_clients = [f'- slug: {slug}', '  clients:', '    - clientId: pulse', f'      redirectUris: ["https://{slug}-pulse.{domain}/*"]', f'      webOrigins: ["https://{slug}-pulse.{domain}"]']
client_paths = {'planka': ('/oidc-callback', 'planka'), 'twenty': ('/oauth2/callback', 'twenty'), 'open-webui': ('/oauth/oidc/callback', 'open-webui'), 'mattermost': ('/signup/openid/complete', 'mattermost')}
for e in entries:
    if e['name'] in client_paths:
        cb, cid = client_paths[e['name']]
        host = e['values']['module']['hostname']
        realm_clients += [f'    - clientId: {cid}', f'      redirectUris: ["https://{host}{cb}"]', f'      webOrigins: ["https://{host}"]']
if insert_after_list(hub, r'^(\s*)tenantRealms:\s*$', realm_clients, rf'^\s*-\s*slug:\s*{re.escape(slug)}\s*$\n(?:.*\n){{0,3}}?\s*clients:'):
    changed.append('hub tenantRealms')
# governedGateway.tenants is a map; mcp.servers.<s>.tenants are lists
s = open(hub).read()
if not re.search(rf'^\s{{4}}{re.escape(slug)}:\s*$', s, re.M):
    # Books: a spoke that opts into Akaunting is admitted to mcp-akaunting.
    servers = [e['name'] for e in entries if e['name'] in ('planka', 'akaunting')] + ['outlook']
    personas_yaml = '      personas:\n        - main\n        - coding-agent\n' if 'planka' in servers else ''
    block = f'    {slug}:\n      policySet: default\n      servers:\n' + ''.join(f'        - {x}\n' for x in sorted(set(servers))) + personas_yaml + '      rateLimitPerMinute: 120\n'
    lines = s.split('\n'); gg = next(i for i, l in enumerate(lines) if l.startswith('governedGateway:'))
    ti = next(i for i in range(gg + 1, len(lines)) if lines[i] == '  tenants:')
    j = ti + 1
    while j < len(lines) and (lines[j].startswith('    ') or lines[j].strip() == '' and j + 1 < len(lines) and lines[j + 1].startswith('    ')):
        j += 1
    lines[j:j] = block.rstrip('\n').split('\n')
    s = '\n'.join(lines)
    changed.append('hub governedGateway.tenants')
    for srv in sorted(set(servers)):
        s = re.sub(rf'(^    {re.escape(srv)}:\n(?:      .*\n)*?      tenants:\n(?:        - .*\n)*)', lambda m: m.group(1) + f'        - {slug}\n', s, count=1, flags=re.M)
    changed.append('hub mcp.servers.*.tenants')
    open(hub, 'w').write(s)

# ---- provisioning summary ------------------------------------------------------------------------------
sm_new = [f'tenant--{slug}--GATEWAY_AUTH_TOKEN (random)', f'tenant--{slug}--MCP_TOKEN (random; sha256 into platform--governed-gateway--TENANT_TOKENS until JWT-only)',
          f'tenant--{slug}--LLM_PROXY_KEY (LiteLLM virtual key: budget {b.get("monthlyUsd")} USD, alias tenant-{slug}, tag tenant:{slug})',
          f'tenant--{slug}--CONTROL_API_TOKEN (POST /api/tenants/{slug}/tokens)', f'tenant--{slug}--PULSE_AUTH_SECRET (random)',
          f'tenant--{slug}--PULSE_OIDC_CLIENT_SECRET (from realm bootstrap client pulse)', f'tenant--{slug}--ADMIN_TEMP_PASSWORD (first Pulse admin)',
          f'tenant--{slug}--MEMPALACE_HUB_TOKEN (32-byte bearer when gateway.memory.mempalace.transport == http)']
for e in entries:
    if e['name'] == 'planka':
        sm_new += [f'tenant--{slug}--PLANKA_DB_PASSWORD', f'tenant--{slug}--PLANKA_ADMIN_PASSWORD', f'tenant--{slug}--PLANKA_SECRET_KEY (copy from legacy if sessions/API keys should survive; else random)', f'int--planka--{slug}--API_KEY (after first login, runbook module-authoring 7)', f'int--planka--{slug}--<PERSONA>_API_KEY (containers provisioned by Terraform; identities hook mints keys)']
    if e['name'] == 'twenty':
        sm_new += [f'tenant--{slug}--TWENTY_DB_PASSWORD', f'tenant--{slug}--TWENTY_APP_SECRET (COPY from legacy: encrypted tokens in the restored DB)', f'tenant--{slug}--TWENTY_OAUTH2_COOKIE_SECRET (random)']
        if microsoft:
            sm_new += [f'tenant--{slug}--TWENTY_MICROSOFT_CLIENT_ID and tenant--{slug}--TWENTY_MICROSOFT_CLIENT_SECRET (HUMAN: from the tenant\'s Twenty Entra app, see "Microsoft sign-in" below; never minted by tooling)']
    if e['name'] == 'mattermost':
        sm_new += [f'tenant--{slug}--MATTERMOST_DB_PASSWORD', f'tenant--{slug}--MATTERMOST_AT_REST_KEY', f'tenant--{slug}--MATTERMOST_PUBLIC_LINK_SALT']
    if e['name'] == 'open-webui':
        sm_new += [f'tenant--{slug}--OPENWEBUI_DB_PASSWORD', f'tenant--{slug}--OPENWEBUI_SECRET_KEY', f'tenant--{slug}--OPENWEBUI_LLM_KEY']
sm_new += [f'tenant--{slug}--{x} (secrets-copy.sh --from-overlay)' for x in extra]
dbs = []
for e in entries:
    if e['name'] in ('planka', 'twenty', 'mattermost', 'open-webui'):
        dbs.append(f"{e['name'].replace('-', '_')}_{slug.replace('-', '_')}")
if azure:
    step1 = (f'1. Terraform (Azure env, applied before this rendering: the values come from its outputs): `{slug}` in `tenant_slugs` -> user-assigned identities '
             f'`{slug}/{{sidecar,pulse,external-secrets,module-*}}` with federated credentials on `spoke-{slug}`, tenant vault `{az["vault_name"] or az["vault"]}`, '
             f'containers `{", ".join(sorted(az["containers"].values()))}` in `{az["account"]}`.')
    step2 = (f'2. Databases and roles on the Flexible Servers for the opted-in modules: {", ".join("`%s`" % d for d in dbs) or "none"} '
             f'(`mint-tenant-secrets.sh {slug} --provider azure`, then `gen-sql-prepare.py {slug} <modules> --provider azure`).')
    step3 = '3. Key Vault (plan unit A1 names, tenant vault) logical names to create/mint (`mint-tenant-secrets.sh --provider azure`):'
    copy_line = f'   Carried over from the source Secret Manager (`secrets-copy.sh {slug} --provider azure --execute`): `int--*--{slug}--*`, `tenant--{slug}--TENANT_MSTEAMS_*`, `tenant--{slug}--TWENTY_MICROSOFT_*`.'
else:
    step1 = f'1. Terraform (needs-apply PR, not applied by tooling): add `{slug}` to `tenant_slugs` in the env tfvars -> tenant GSA `tenant-{slug}@`, WI bindings (gateway sidecar, pulse, module-*), buckets `{project}-{slug}-{{backups,docs,datasets,dashboards,filemanager,audit}}`, SecretStore IAM prefix `tenant--{slug}--`.'
    step2 = f'2. Databases and roles on the Axle instance for the opted-in modules: {", ".join("`%s`" % d for d in dbs) or "none"} (runbook module-authoring 5 + sql-hardening).'
    step3 = '3. Secret Manager names (create/mint):'
    copy_line = f'   Copies from legacy (names only, `secrets-copy.sh {slug} --execute --from-overlay`): see `secrets-map.tsv`.'
md = [f'# Provisioning summary: `{slug}` ({provider})', '', f'Files rendered under `spokes/{slug}/` (values, modules, pulse-values, egress-allowlist); appended: {", ".join(changed) or "nothing (already present)"}.', '',
      '## Order of operations', '', step1, step2, step3, '']
md += [f'   - `{x}`' for x in sm_new]
md += ['', copy_line, '',
       f'4. Fleet PR with this rendering (CI: yamllint, structure). Argo creates `spoke-{slug}` (0 personas beyond `main` until import-state.sh), the realm bootstrap converges `client-{slug}` clients, module Applications run backup -> migrate -> verify.',
       (f'5. `import-state.sh {slug} --provider azure` then `import-modules.sh {slug} --provider azure` then `test-spoke.sh {slug} --provider azure --parity` (docs/migration/azure-spoke-migration.md).' if azure
        else f'5. `import-state.sh {slug}` then `import-modules.sh {slug}` then `test-spoke.sh {slug}`.'),
       f'6. Spoke wiki (docs/runbooks/spoke-wiki.md): `wiki/` in `{v["wiki"]["repo"]}` from `docs/templates/spoke-wiki`, publish step for `wiki/**`, the tenant names scribe and reviewer (`wiki.scribe` / `wiki.reviewer`), the daily `wiki-upkeep` cron on the gateway.', '']
twenty_e = next((e for e in entries if e['name'] == 'twenty'), None)
store_label = f"Key Vault `{az.get('vault_name') or az.get('vault')}`" if azure else f'Secret Manager `{project}`'
if twenty_e and microsoft:
    crm = twenty_e['values']['module']['hostname']
    md += ['## Microsoft sign-in for the CRM (Twenty "Continue with Microsoft")', '',
           'Rendered under the twenty entry: `twenty.auth.microsoft` and `AUTH_MICROSOFT_APIS_CALLBACK_URL` (modules/twenty/README.md "Sign-in methods", Microsoft spoke checklist). Human steps in the customer\'s Entra tenant, before the fleet PR merges:', '',
           f'1. New **multi-tenant** app registration (AzureADMultipleOrgs), e.g. "Axle CRM ({slug})": Twenty uses the `common` endpoint, so the realm\'s single-tenant Keycloak broker app cannot be reused (AADSTS50194).',
           f'2. Web redirect URIs: `https://{crm}/auth/microsoft/redirect` and `https://{crm}/auth/microsoft-apis/get-access-token`.',
           '3. Delegated Microsoft Graph `openid`, `email`, `profile`, `offline_access`, `User.Read`; admin consent; enterprise app "Assignment required" on, then assign each person.',
           f'4. {store_label}: `tenant--{slug}--TWENTY_MICROSOFT_CLIENT_ID` and `tenant--{slug}--TWENTY_MICROSOFT_CLIENT_SECRET` (client secret piped, never printed; never overwrite an existing pair).',
           '5. After sync: ExternalSecret `module-twenty-auth` SecretSynced, then the sign-in page shows "Continue with Microsoft".', '']
elif twenty_e:
    md += ['## CRM sign-in', '', 'No Microsoft sign-in rendered for Twenty (no `--microsoft-sso`, realm does not broker Microsoft). If the tenant signs in with Microsoft, re-run with `--microsoft-sso`; your-org-fleet CI `twenty-auth` fails a Microsoft spoke that enables Twenty without it.', '']
if pending:
    md += ['## Legacy modules without an Axle module (open dependencies)', ''] + [f'- `{p}`' for p in pending] + ['']
if notes:
    md += ['## Notes', ''] + [f'- {n}' for n in notes] + ['']
open(os.path.join(outdir, f'provision-{slug}.md'), 'w').write('\n'.join(md))
print(json.dumps({'provider': provider, 'spoke_dir': spoke, 'modules': [e['name'] for e in entries], 'pending_modules': pending, 'changed': changed, 'secrets_extra': extra, 'twenty_microsoft': bool(microsoft and any(e['name'] == 'twenty' for e in entries))}))
PY

if [ "$COMMIT" = 1 ]; then
  ( cd "$FLEET_DIR" && git checkout -q -B "migrate/$SLUG-provision" && git add -A "spokes/$SLUG" roster.yaml bootstrap/values/axle-argocd-bootstrap.yaml hub/values.yaml \
    && git -c user.name="${FLEET_GIT_NAME:-axle-migrate}" -c user.email="${FLEET_GIT_EMAIL:-axle-migrate@localhost}" commit -q -m "feat($SLUG): provision migrated spoke (values, modules, pulse, realm clients)" -m "Rendered by axle/tools/migrate/provision-spoke.sh from the read-only legacy inventory." \
    && log "committed on migrate/$SLUG-provision; push and open the PR: gh pr create --fill" )
fi
log "summary: $WORK/converted/provision-$SLUG.md"

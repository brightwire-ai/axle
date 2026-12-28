"""Scripts that run inside an Axle pod with `kubectl exec -i` on stdin.

Two forms, picked per container:
  shell  bash + curl in the container: tools/identity/identity-token.sh and tools/objects/axle-objects.sh from this
         checkout are sent on stdin with the commands, so the hooks' own helpers are what is tested.
  node   the sidecar and control-api images ship node but no curl: the image's own identity and objects modules
         (services/sidecar/src/identity.js + objects/objects.js, services/control-api/src/cloud/identity.js +
         cloud/objects/objects.js), the same A2/A3 contract as the shell helpers, built from the pod's env.
Both print one JSON line. Tokens and secret values never leave the pod: only lengths, HTTP statuses, JWT claims
that name the identity (aud, iss, appid/azp, oid/sub, exp) and object versions are printed.
"""

import json
import os

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
IDENTITY_SH = os.path.join(REPO, "tools", "identity", "identity-token.sh")
OBJECTS_SH = os.path.join(REPO, "tools", "objects", "axle-objects.sh")

# Module paths inside the images (WORKDIR /app, COPY src ./src).
MODULES = {
    "sidecar": {
        "identity": "/app/src/identity.js",
        "objects": "/app/src/objects/objects.js",
    },
    "control-api": {
        "identity": "/app/src/cloud/identity.js",
        "objects": "/app/src/cloud/objects/objects.js",
    },
}

_PRELUDE = r"""
const P = %(params)s;
const env = process.env;
const provider = (env.AXLE_CLOUD_PROVIDER || 'gcp').toLowerCase();
const azure = { tenantId: env.AZURE_TENANT_ID || '', clientId: env.AZURE_CLIENT_ID || '', federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE || '',
  authorityHost: env.AZURE_AUTHORITY_HOST || 'https://login.microsoftonline.com' };
const scrub = (m) => String((m && m.message) || m || '').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]').replace(/ya29\.[\w.-]+/g, '[REDACTED]').slice(0, 200);
const out = (o) => { console.log(JSON.stringify(o)); };
let identity = null, objects = null, setupError = '';
try {
  const idm = await import(P.modules.identity);
  identity = P.kind === 'sidecar'
    ? idm.createIdentity({ cloud: { provider, azure }, gcpCredentialsPath: env.GOOGLE_APPLICATION_CREDENTIALS || '' })
    : new idm.Identity({ provider, azure });
  if (P.objects) {
    const om = await import(P.modules.objects);
    objects = om.createObjects({ token: (s) => identity.token(s), ...(env.AZURE_BLOB_ENDPOINT ? { blobEndpoint: env.AZURE_BLOB_ENDPOINT } : {}) });
  }
} catch (e) { setupError = scrub(e); }
if (setupError) { out({ provider, setupError }); process.exit(0); }
const claims = (tok) => {
  try {
    const p = JSON.parse(Buffer.from(tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return { aud: p.aud, iss: p.iss, appid: p.appid || p.azp, oid: p.oid || p.sub, exp: p.exp };
  } catch { return null; }
};
"""


def _node(kind, body, params, objects=False):
    p = dict(params, kind=kind, modules=MODULES[kind], objects=objects)
    return (_PRELUDE % {"params": json.dumps(p)}) + body


IDENTITY_BODY = r"""
const results = [];
for (const scope of P.scopes) {
  try {
    const tok = await identity.token(scope);
    results.push({ scope, ok: typeof tok === 'string' && tok.length > 20, length: (tok || '').length, claims: claims(tok || '') });
  } catch (e) { results.push({ scope, ok: false, error: scrub(e) }); }
}
out({ provider, via: 'node', results });
"""

OBJECTS_BODY = r"""
const steps = [];
const step = async (name, fn) => { try { const d = await fn(); steps.push({ step: name, ok: d.ok !== false, detail: d.detail || '' }); return d; }
  catch (e) { steps.push({ step: name, ok: false, detail: scrub(e) + (e.status ? ` (HTTP ${e.status})` : '') }); return null; } };
const body = Buffer.from(P.payload, 'utf8');
const put = await step('put', async () => { const r = await objects.put(P.url, body, { contentType: 'text/plain' }); return { detail: `version ${r.version}` }; });
if (put) {
  await step('stat', async () => { const h = await objects.head(P.url); return { ok: !!h && h.size === body.length, detail: h ? `size ${h.size} version ${h.version}` : 'absent' }; });
  await step('get', async () => { const g = await objects.get(P.url); const same = !!g && Buffer.compare(g.data, body) === 0; return { ok: same, detail: g ? `${g.data.length} bytes, ${same ? 'identical' : 'DIFFERENT'}` : 'absent' }; });
}
await step('rm', async () => { const d = await objects.delete(P.url); return { ok: put ? d === true : true, detail: d ? 'deleted' : 'absent' }; });
await step('gone', async () => { const h = await objects.head(P.url); return { ok: !h, detail: h ? 'still present' : 'absent' }; });
out({ provider, via: 'node', steps });
"""

AUDIT_BODY = r"""
const steps = [];
let g = null;
try { g = await objects.get(P.url); } catch (e) { steps.push({ step: 'get', ok: false, detail: scrub(e) }); }
if (g) {
  steps.push({ step: 'get', ok: true, detail: `${g.data.length} bytes` });
  const attempts = [['append-only overwrite (if-none-match)', { ifNoneMatch: true }]];
  if (provider === 'azure') attempts.push(['unconditional overwrite (immutability policy)', {}]);
  for (const [name, opts] of attempts) {
    try {
      const r = await objects.put(P.url, g.data, { contentType: g.contentType || 'application/x-ndjson', ...opts });
      steps.push({ step: name, ok: false, detail: `ACCEPTED (new version ${r.version}; bytes unchanged)` });
    } catch (e) {
      const refused = [403, 409, 412].includes(e.status);
      steps.push({ step: name, ok: refused, detail: `refused HTTP ${e.status || '?'} ${e.code || ''}`.trim() + (refused ? '' : `: ${scrub(e)}`) });
    }
  }
} else if (!steps.length) steps.push({ step: 'get', ok: false, detail: 'object absent' });
out({ provider, via: 'node', steps });
"""

SECRET_READ_BODY = r"""
const results = [];
let tok = null;
try { tok = await identity.token('secrets'); } catch (e) { out({ provider, tokenError: scrub(e) }); process.exit(0); }
for (const t of P.targets) {
  try {
    const res = await fetch(t.url, { headers: { authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(20000) });
    await res.arrayBuffer();
    results.push({ label: t.label, status: res.status });
  } catch (e) { results.push({ label: t.label, status: null, error: scrub(e) }); }
}
out({ provider, results });
"""

DISCOVERY_JS = r"""
const P = %(params)s;
const results = [];
for (const u of P.urls) {
  try {
    const res = await fetch(u, { signal: AbortSignal.timeout(15000) });
    let issuer = null;
    try { issuer = (await res.json()).issuer || null; } catch {}
    results.push({ url: u, status: res.status, issuer });
  } catch (e) { results.push({ url: u, status: null, error: String(e && (e.cause && e.cause.code || e.message) || e).slice(0, 160) }); }
}
console.log(JSON.stringify({ results }));
"""


def identity_node(kind, scopes):
    return _node(kind, IDENTITY_BODY, {"scopes": list(scopes)})


def objects_node(kind, url, payload):
    return _node(kind, OBJECTS_BODY, {"url": url, "payload": payload}, objects=True)


def audit_node(url):
    return _node("control-api", AUDIT_BODY, {"url": url}, objects=True)


def secret_read_node(kind, targets):
    return _node(kind, SECRET_READ_BODY, {"targets": targets})


def discovery_node(urls):
    return DISCOVERY_JS % {"params": json.dumps({"urls": list(urls)})}


# Tenant MCP JWT (services/sidecar mcpjwt.js), from the sidecar container: its own /status (the rotator's current token
# and last error), then one tools/list through its loopback JWT proxy, the path every tenant mcp.local.json5 entry uses.
# Only statuses, timestamps and scrubbed error text are printed, never the token.
MCP_JWT_JS = r"""
const P = %(params)s;
const env = process.env;
const out = (o) => { console.log(JSON.stringify(o)); };
const scrub = (m) => String((m && ((m.cause && m.cause.code) || m.message)) || m || '').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]').slice(0, 200);
let status;
try {
  const r = await fetch(`http://127.0.0.1:${Number(env.AXLE_LISTEN_PORT || 9090)}/status`, { signal: AbortSignal.timeout(15000) });
  status = await r.json();
} catch (e) { out({ statusError: scrub(e) }); process.exit(0); }
const j = status.mcpJwt || null;
const res = { slug: status.slug || null, mcpJwt: j && { enabled: Boolean(j.enabled), expiresAt: j.expiresAt || null, fetchedAt: j.fetchedAt || null,
  lastError: j.lastError ? { at: j.lastError.at || null, status: j.lastError.status ?? null, error: scrub(j.lastError.error) } : null } };
const port = status.mcpProxy && status.mcpProxy.port;
if (port && j && j.enabled) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/mcp/${P.server}`, { method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    const text = await r.text();
    let code = null, reason = null;
    try { const e = JSON.parse(text).error; if (e) { code = e.code ?? null; reason = scrub((e.data && (e.data.reason || e.data.type)) || e.message); } } catch {}
    res.proxy = { server: P.server, status: r.status, code, reason };
  } catch (e) { res.proxy = { server: P.server, status: null, code: null, reason: scrub(e) }; }
}
out(res);
"""


def mcp_jwt_node(server="planka"):
    return MCP_JWT_JS % {"params": json.dumps({"server": server, "probe": "mcp-jwt"})}


def _helpers():
    with (
        open(IDENTITY_SH, encoding="utf-8") as a,
        open(OBJECTS_SH, encoding="utf-8") as b,
    ):
        # axle-objects.sh sources identity-token.sh from its own directory; inline both instead.
        objs = "\n".join(
            ln
            for ln in b.read().splitlines()
            if 'identity-token.sh"' not in ln or not ln.lstrip().startswith(".")
        )
        return a.read() + "\n" + objs + "\n"


def identity_shell(scopes):
    lines = ["set -u", "emit() { printf '%s\\n' \"$1\"; }", 'res=""']
    for s in scopes:
        lines.append(
            f'if t=$(axle_identity_token {s} 2>/tmp/axle-conf-err); then res="$res{{\\"scope\\":\\"{s}\\",\\"ok\\":true,\\"length\\":${{#t}}}},"; '
            f'else res="$res{{\\"scope\\":\\"{s}\\",\\"ok\\":false,\\"error\\":\\"$(head -c 160 /tmp/axle-conf-err | tr -d \'"\\\\\\n\')\\"}},"; fi; unset t'
        )
    lines.append(
        'rm -f /tmp/axle-conf-err; printf \'{"provider":"%s","via":"shell","results":[%s]}\\n\' "${AXLE_CLOUD_PROVIDER:-gcp}" "${res%,}"'
    )
    return _helpers() + "\n".join(lines) + "\n"


def objects_shell(url, payload):
    body = f"""set -u
f=$(mktemp); g=$(mktemp); printf '%s' {json.dumps(payload)} > "$f"
st=""; add() {{ st="$st{{\\"step\\":\\"$1\\",\\"ok\\":$2,\\"detail\\":\\"$3\\"}},"; }}
u={json.dumps(url)}
if v=$(axle_objects put "$u" "$f" text/plain 2>/dev/null); then add put true "version $v"; put=1; else add put false "upload failed"; put=0; fi
if [ $put = 1 ]; then
  v=$(axle_objects stat "$u" 2>/dev/null || true)
  if [ -n "$v" ]; then add stat true "version $v"; else add stat false "absent"; fi
  if axle_objects get "$u" "$g" 2>/dev/null && cmp -s "$f" "$g"; then add get true "identical"; else add get false "missing or different"; fi
fi
if axle_objects rm "$u" 2>/dev/null; then add rm true "deleted"; else add rm false "delete failed"; fi
v=$(axle_objects stat "$u" 2>/dev/null || true)
if [ -z "$v" ]; then add gone true "absent"; else add gone false "still present"; fi
rm -f "$f" "$g"; printf '{{"provider":"%s","via":"shell","steps":[%s]}}\\n' "${{AXLE_CLOUD_PROVIDER:-gcp}}" "${{st%,}}"
"""
    return _helpers() + body

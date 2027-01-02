"""Stub CLIs for the tools/migrate tests (plan unit A12): az, azcopy, gcloud, kubectl, curl, gh and the in-pod
clients, backed by plain directories, so every --provider azure branch runs on any machine without a cloud.

    Key Vault       <tmp>/kv/<vault>/<in-vault name>
    Blob            <tmp>/blob/<account>/<container>/<key>; the MD5 azcopy --put-md5 records in <tmp>/blob/.md5/...
    Cloud Storage   <tmp>/gcs/<bucket>/<key>
    Secret Manager  <tmp>/sm/<project>/<name>
    clusters        a JSON fixture: pods with a local root directory standing in for their filesystem (/state, /tmp)
                    and the tools on their PATH; `kubectl exec` runs the command locally against that root

Every call is appended to <tmp>/calls.log as one line (names, never values). The stubs are Python scripts with
`#!/usr/bin/env python3`; the bash tools under test find them first on PATH.
"""

import json
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path

GNU = [
    "/opt/homebrew/opt/coreutils/libexec/gnubin",
    "/opt/homebrew/opt/gnu-sed/libexec/gnubin",
    "/opt/homebrew/opt/grep/libexec/gnubin",
    "/opt/homebrew/opt/findutils/libexec/gnubin",
    "/opt/homebrew/opt/gnu-tar/libexec/gnubin",
]
MIGRATE = Path(__file__).resolve().parents[1]
REPO = MIGRATE.parents[1]

COMMON = r"""#!/usr/bin/env python3
import base64, hashlib, json, os, sys, urllib.parse
from pathlib import Path
T = Path(os.environ['STUB_ROOT'])
def log(line):
    with open(T / 'calls.log', 'a') as f:
        f.write(line.replace('\n', ' ') + '\n')
def opt(args, name, default=None):
    return args[args.index(name) + 1] if name in args else default
def md5b64(p):
    return base64.b64encode(hashlib.md5(Path(p).read_bytes()).digest()).decode()
def copytree(src, dst):
    n = 0
    for r, _d, fs in os.walk(src):
        for f in fs:
            s = Path(r) / f; d = Path(dst) / s.relative_to(src)
            d.parent.mkdir(parents=True, exist_ok=True); d.write_bytes(s.read_bytes()); n += 1
    return n
"""

AZ = (
    COMMON
    + r"""
a = sys.argv[1:]
grp = ' '.join(a[:3])
if a[:2] == ['keyvault', 'secret']:
    vault, name = opt(a, '--vault-name'), opt(a, '--name')
    tags = []
    if '--tags' in a:
        i = a.index('--tags') + 1
        while i < len(a) and not a[i].startswith('--'):
            tags.append(a[i]); i += 1
    log(f"az keyvault secret {a[2]} vault={vault} name={name} tags={' '.join(tags)}")
    f = T / 'kv' / vault / name
    if a[2] == 'show':
        if not f.exists():
            sys.stderr.write('SecretNotFound\n'); sys.exit(3)
        print(f.read_text() if opt(a, '--query') == 'value' else f'https://{vault}.vault.azure.net/secrets/{name}/1')
    elif a[2] == 'set':
        f.parent.mkdir(parents=True, exist_ok=True); f.write_bytes(Path(opt(a, '--file')).read_bytes())
    sys.exit(0)
if a[:2] == ['storage', 'blob'] or a[:2] == ['storage', 'container']:
    acct = opt(a, '--account-name')
    if a[1] == 'container':
        cont = opt(a, '--name'); log(f'az storage container exists {acct}/{cont}')
        if os.environ.get('AZ_CONTAINER_FAIL'):
            sys.stderr.write('ERROR: AADSTS700082: The refresh token has expired\n'); sys.exit(1)
        print('true' if (T / 'blob' / acct / cont).is_dir() else 'false'); sys.exit(0)
    cont = opt(a, '--container-name'); base = T / 'blob' / acct / cont
    if a[2] == 'list':
        pre = opt(a, '--prefix', '') or ''
        log(f'az storage blob list {acct}/{cont} prefix={pre}')
        if os.environ.get('AZ_LIST_FAIL'):
            sys.stderr.write('AuthorizationPermissionMismatch\n'); sys.exit(1)
        out = []
        for r, _d, fs in os.walk(base):
            for f in fs:
                p = Path(r) / f; k = str(p.relative_to(base))
                if k.startswith(pre):
                    m = T / 'blob' / '.md5' / acct / cont / k
                    out.append({'name': k, 'md5': m.read_text() if m.exists() else None, 'size': p.stat().st_size})
        print(json.dumps(sorted(out, key=lambda o: o['name'])))
    elif a[2] == 'exists':
        name = opt(a, '--name'); log(f'az storage blob exists {acct}/{cont}/{name}')
        if os.environ.get('AZ_EXISTS_FAIL'):
            sys.stderr.write('AuthorizationPermissionMismatch\n'); sys.exit(1)
        print('true' if (base / name).is_file() else 'false')
    elif a[2] == 'download':
        name = opt(a, '--name'); log(f'az storage blob download {acct}/{cont}/{name}')
        if not (base / name).is_file():
            sys.stderr.write('BlobNotFound\n'); sys.exit(3)
        Path(opt(a, '--file')).write_bytes((base / name).read_bytes())
    sys.exit(0)
log('az ' + grp + ' (unhandled)'); sys.exit(2)
"""
)

AZCOPY = (
    COMMON
    + r"""
a = sys.argv[1:]
def blob(u):
    p = urllib.parse.urlparse(u)
    acct = p.netloc.split('.')[0]
    cont, _, key = urllib.parse.unquote(p.path.lstrip('/')).partition('/')
    return acct, cont, key
verb, src, dst = a[0], a[1], a[2]
if os.environ.get('AZCOPY_FAIL') == '403':
    print('RESPONSE 403: AuthorizationPermissionMismatch This request is not authorized to perform this operation using this permission.')
    sys.exit(1)
md5 = '--put-md5' in a
log(f"azcopy {verb} {src if not src.startswith('https') else 'blob:' + '/'.join(blob(src))} -> {dst if not dst.startswith('https') else 'blob:' + '/'.join(blob(dst))} put-md5={md5} login={os.environ.get('AZCOPY_AUTO_LOGIN_TYPE', '')}")
def put(local, acct, cont, key):
    d = T / 'blob' / acct / cont / key; d.parent.mkdir(parents=True, exist_ok=True); d.write_bytes(Path(local).read_bytes())
    m = T / 'blob' / '.md5' / acct / cont / key
    if md5:
        m.parent.mkdir(parents=True, exist_ok=True); m.write_text(md5b64(local))
    elif m.exists():
        m.unlink()
if dst.startswith('https'):
    acct, cont, key = blob(dst)
    if verb == 'copy':
        put(src, acct, cont, key)
    else:
        for r, _d, fs in os.walk(src):
            for f in fs:
                p = Path(r) / f; put(p, acct, cont, (key + '/' if key else '') + str(p.relative_to(src)))
else:
    acct, cont, key = blob(src); base = T / 'blob' / acct / cont
    if verb == 'copy':
        Path(dst).write_bytes((base / key).read_bytes())
    else:
        copytree(base / key if key else base, dst)
"""
)

GCLOUD = (
    COMMON
    + r"""
a = sys.argv[1:]
cfg = os.environ.get('CLOUDSDK_CONFIG', '')
log(f"gcloud cfg={os.path.basename(cfg)} {' '.join(x for x in a if not x.startswith('--filter'))}")
if os.environ.get('GCLOUD_FAIL'):
    sys.exit(99)
def gs(u):
    b, _, k = u[5:].partition('/'); return T / 'gcs' / b, k
if a[:2] == ['config', 'get-value']:
    print(os.environ.get('GCLOUD_PROJECT', '')); sys.exit(0)
if a[0] == 'storage':
    v = a[1]
    if v == 'cp':
        s, d = a[2], a[3]
        if s.startswith('gs://'):
            b, k = gs(s); Path(d).write_bytes((b / k).read_bytes())
        else:
            b, k = gs(d); (b / k).parent.mkdir(parents=True, exist_ok=True); (b / k).write_bytes(Path(s).read_bytes())
    elif v == 'rsync':
        s, d = [x for x in a[2:] if not x.startswith('-')][:2]
        if s.startswith('gs://'):
            b, k = gs(s.rstrip('/')); copytree(b / k, d)
        else:
            b, k = gs(d.rstrip('/')); copytree(s, b / k)
    elif v == 'ls':
        u = a[-1]; b, k = gs(u.rstrip('/'))
        if os.environ.get('GCS_LS_FAIL'):
            sys.stderr.write('ERROR: (gcloud.storage.ls) HTTPError 503: backend unavailable\n'); sys.exit(1)
        if not b.exists():
            sys.stderr.write(f'ERROR: (gcloud.storage.ls) gs://{b.name} not found: 404.\nBucketNotFoundException: 404 gs://{b.name} bucket does not exist.\n'); sys.exit(1)
        if not (b / k).exists():
            sys.stderr.write('ERROR: (gcloud.storage.ls) One or more URLs matched no objects.\n'); sys.exit(1)
        print(u)
    elif v == 'objects' and a[2] == 'list':
        b, k = gs(a[3]); pre = k.replace('**', '')
        if os.environ.get('GCS_LIST_FAIL'):
            sys.stderr.write('ERROR: (gcloud.storage.objects.list) HTTPError 403: does not have storage.objects.list access\n'); sys.exit(1)
        if not b.exists():
            sys.stderr.write('ERROR: (gcloud.storage.objects.list) One or more URLs matched no objects.\n'); sys.exit(1)
        out = []
        for r, _d, fs in os.walk(b):
            for f in fs:
                p = Path(r) / f; n = str(p.relative_to(b))
                if n.startswith(pre):
                    # GCS_CMEK: customer-managed-key objects list without md5_hash unless --fetch-encrypted-object-hashes
                    md5 = None if os.environ.get('GCS_CMEK') and '--fetch-encrypted-object-hashes' not in a else md5b64(p)
                    # GCS_NONCURRENT: a versioned bucket lists every generation; the older one carries noncurrent_time
                    if os.environ.get('GCS_NONCURRENT'):
                        out.append({'name': n, 'md5_hash': base64.b64encode(hashlib.md5(b'older generation').digest()).decode(),
                                    'size': 16, 'noncurrent_time': '2026-10-01T00:00:00+0000'})
                    out.append({'name': n, 'md5_hash': md5, 'size': p.stat().st_size, 'noncurrent_time': None})
        print(json.dumps(out))
    sys.exit(0)
if a[0] == 'secrets':
    proj = opt(a, '--project', {'gcloud-source': 'src-proj', 'gcloud-axle': 'axle-proj'}.get(os.path.basename(cfg), os.environ.get('GCLOUD_PROJECT', '')))
    store = T / 'sm' / proj
    if a[1] == 'list':
        for p in sorted(store.iterdir()) if store.exists() else []:
            print(f'projects/{proj}/secrets/{p.name}')
    elif a[1] == 'versions' and a[2] == 'access':
        f = store / opt(a, '--secret')
        if not f.exists():
            sys.exit(5)
        sys.stdout.write(f.read_text())
    elif a[1] == 'describe':
        sys.exit(0 if (store / a[2]).exists() else 5)
    sys.exit(0)
sys.exit(2)
"""
)

CURL = (
    COMMON
    + r"""
a = sys.argv[1:]
out = opt(a, '-o'); w = opt(a, '-w', ''); method = opt(a, '-X', 'GET')
url = next((x for x in a if x.startswith('http')), '')
req_body = opt(a, '-d', '') or ''
auth = ''
hdr_flag = ''
for i, x in enumerate(a):
    if x == '-H' and i + 1 < len(a):
        low = a[i + 1].lower()
        if low.startswith('authorization:'):
            auth = hashlib.sha256(a[i + 1].split(' ', 2)[-1].encode()).hexdigest()[:12]
        elif low.startswith('x-api-key:'):
            auth = hashlib.sha256(a[i + 1].split(':', 1)[-1].strip().encode()).hexdigest()[:12]
            hdr_flag = ' cli_hdr=1'
cfg_path = opt(a, '-K')
if cfg_path is None:
    cfg_path = opt(a, '--config')
if cfg_path is not None:
    cfg_txt = sys.stdin.read() if cfg_path == '-' else Path(cfg_path).read_text()
    for line in cfg_txt.splitlines():
        s = line.strip()
        if s.startswith('header'):
            _, _, val = s.partition('=')
            val = val.strip().strip('"').replace('\\"', '"').replace('\\\\', '\\')
            low = val.lower()
            if low.startswith('authorization:'):
                auth = hashlib.sha256(val.split(' ', 2)[-1].encode()).hexdigest()[:12]
            elif low.startswith('x-api-key:'):
                auth = hashlib.sha256(val.split(':', 1)[-1].strip().encode()).hexdigest()[:12]
log(f'curl {method} {url} auth={auth}{hdr_flag}')
routes = json.loads(Path(os.environ['CURL_ROUTES']).read_text()) if os.environ.get('CURL_ROUTES') else []
code, body = 200, '{}'
for idx, r in enumerate(routes):
    if r['match'] in url and r.get('method', method) == method and r.get('bodyContains', '') in req_body:
        if 'sequence' in r and r['sequence']:
            cpath = T / f'curl-seq-{idx}.count'
            n = int(cpath.read_text()) if cpath.exists() else 0
            cpath.write_text(str(n + 1))
            entry = r['sequence'][min(n, len(r['sequence']) - 1)]
            code, body = entry.get('code', 200), entry.get('body', '{}')
        else:
            code, body = r.get('code', 200), r.get('body', '{}')
        if not isinstance(body, str):
            body = json.dumps(body, separators=(',', ':'))
        break
if out:
    Path(out).write_text(body)
else:
    sys.stdout.write(body)
if w:
    sys.stdout.write(w.replace('%{http_code}', str(code)).replace('%{redirect_url}', ''))
"""
)

GH = (
    COMMON
    + r"""
log('gh ' + ' '.join(sys.argv[1:]))
print('https://github.com/example/fleet/pull/1')
"""
)

KUBECTL = (
    COMMON
    + r"""
import re, subprocess, time
a = sys.argv[1:]
kc = os.environ.get('KUBECONFIG', '')
fx = json.loads((T / 'kube.json').read_text())
cluster = fx['contexts'].get(kc, 'unknown')
C = fx['clusters'].setdefault(cluster, {'namespaces': {}})
def save():
    (T / 'kube.json').write_text(json.dumps(fx))
ns = opt(a, '-n', 'default')
words, i = [], 0
while i < len(a):
    x = a[i]
    if x == '--':
        break
    if x in ('-n', '--namespace', '-l', '--selector', '--field-selector', '-o', '--output', '-c', '--container', '-f', '--tail', '--since'):
        i += 2; continue
    if x.startswith('-'):
        i += 1; continue
    words.append(x); i += 1
verb = words[0] if words else ''
log(f"kubectl ctx={cluster} {' '.join(a[:a.index('--')] if '--' in a else a)}")
N = C['namespaces'].setdefault(ns, {})
pods = N.setdefault('pods', [])
def pod_obj(p):
    cs = p.get('containers', ['main'])
    cnames = [c['name'] if isinstance(c, dict) else c for c in cs]
    cstats = [
        {'name': c['name'], 'ready': c.get('ready', True), 'restartCount': c.get('restarts', 0)}
        if isinstance(c, dict)
        else {'name': c, 'ready': True, 'restartCount': 0}
        for c in cs
    ]
    return {'metadata': {'name': p['name'], 'labels': p.get('labels', {}), 'creationTimestamp': p.get('created', '2026-10-01T00:00:00Z')},
            'spec': {'nodeName': p.get('node', ''), 'containers': [{'name': c, 'volumeMounts': []} for c in cnames],
                     'volumes': p.get('volumes', []), 'tolerations': p.get('tolerations', [])},
            'status': {'phase': p.get('phase', 'Running'), 'containerStatuses': cstats}}
def select(items):
    sel = opt(a, '-l') or opt(a, '--selector')
    fs = opt(a, '--field-selector')
    out = []
    for p in items:
        ok = True
        for term in (sel.split(',') if sel else []):
            if '!=' in term:
                k, v = term.split('!='); ok &= p.get('labels', {}).get(k) != v
            else:
                k, v = term.split('='); ok &= p.get('labels', {}).get(k) == v
        if fs and fs == 'status.phase=Running':
            ok &= p.get('phase', 'Running') == 'Running'
        if ok:
            out.append(p)
    return out
def jsonpath(obj, tpl):
    names = lambda: [it['metadata']['name'] for it in obj.get('items', [])]
    if tpl == '{range .items[*]}{.metadata.name}{"\\n"}{end}':
        return ''.join(n + '\n' for n in names())
    if tpl == '{range .items[*]}{.metadata.name}{end}':
        return ''.join(names())
    if tpl == '{.items[0].metadata.name}':
        return (names() or [''])[0]
    if tpl == '{.spec.nodeName}':
        return obj['spec']['nodeName']
    if tpl == '{.metadata.creationTimestamp}':
        return obj['metadata']['creationTimestamp']
    if tpl == '{range .spec.containers[*]}{.name}{"\\n"}{end}':
        return ''.join(c['name'] + '\n' for c in obj['spec']['containers'])
    if tpl.startswith('{range .status.containerStatuses'):
        return ''.join(f"{c['name']}={str(c['ready']).lower()}/0 " for c in obj['status']['containerStatuses'])
    m = re.fullmatch(r'\{\.data\.(.+)\}', tpl)
    if m:
        return (obj.get('data') or {}).get(m.group(1).replace('\\.', '.'), '')
    return ''
def emit(obj):
    o = opt(a, '-o') or ''
    if o == 'json':
        print(json.dumps(obj))
    elif o == 'name':
        for it in obj.get('items', []):
            print('pod/' + it['metadata']['name'])
    elif o.startswith('jsonpath='):
        sys.stdout.write(jsonpath(obj, o[len('jsonpath='):]))
if verb == 'get':
    kind, name = words[1], (words[2] if len(words) > 2 else None)
    if kind in ('pod', 'pods'):
        if name:
            p = next((p for p in pods if p['name'] == name), None)
            if not p:
                sys.exit(1)
            emit(pod_obj(p))
        else:
            emit({'items': [pod_obj(p) for p in select(pods)]})
    elif kind in ('cm', 'configmap'):
        cm = (N.get('configmaps') or {}).get(name)
        if cm is None:
            sys.exit(1)
        emit({'data': cm})
    elif kind in ('secret', 'secrets'):
        sec = (N.get('secrets') or {}).get(name)
        if name and sec is None:
            sys.exit(1)
        emit({'data': sec or {}})
    elif kind in ('deploy', 'deployment'):
        d = (N.get('deployments') or {}).get(name) if name else None
        if name and d is None:
            sys.exit(1)
        emit(d or {'items': []})
    elif kind == 'job':
        j = (N.get('jobs') or {}).get(name) if name else None
        if j is not None:
            emit(j)
    elif kind in ('application', 'applications'):
        app = (N.get('applications') or {}).get(name) if name else None
        if name and app is None:
            sys.exit(1)
        emit(app or {'items': []})
    else:
        emit({'items': []})
    sys.exit(0)
if verb == 'apply':
    doc = Path(opt(a, '-f')).read_text()
    (T / 'applied').mkdir(exist_ok=True)
    name = re.search(r'^  name: (\S+)', doc, re.M).group(1); jns = re.search(r'^  namespace: (\S+)', doc, re.M).group(1)
    (T / 'applied' / f'{name}.yaml').write_text(doc)
    root = C.get('jobRoot')
    fx['clusters'][cluster]['namespaces'].setdefault(jns, {}).setdefault('pods', []).append(
        {'name': name + '-abcde', 'labels': {'job-name': name}, 'phase': 'Running', 'node': C.get('jobNode', 'n1'), 'root': root,
         'containers': ['import'], 'tools': []})
    save(); sys.exit(0)
if verb in ('delete', 'logs', 'describe', 'rollout'):
    sys.exit(0)
if verb == 'port-forward':
    if os.environ.get('STUB_PF_SERVE'):
        import socket
        lp = int(words[-1].split(':')[0])
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(('127.0.0.1', lp))
        srv.listen(5)
        while True:
            conn, _ = srv.accept()
            conn.close()
    sys.exit(1)
if verb == 'exec':
    podname = words[1]
    p = next((p for p in pods if p['name'] == podname), None)
    if not p:
        sys.stderr.write(f'pod {podname} not found\n'); sys.exit(1)
    cmd = a[a.index('--') + 1:]
    root = p.get('root')
    def rw(s):
        if not root:
            return s
        pairs = list((p.get('rewrite') or {}).items()) + [('/state', root + '/state'), ('/tmp', root + '/tmp')]
        for i, (k, _v) in enumerate(pairs):  # placeholders first: the replacements may contain /tmp themselves
            s = s.replace(k, f'\0{i}\0')
        for i, (_k, v) in enumerate(pairs):
            s = s.replace(f'\0{i}\0', v)
        return s
    if root:
        os.makedirs(root + '/tmp', exist_ok=True)
    cmd = [rw(x) for x in cmd]
    pbin = T / 'podbin' / podname; pbin.mkdir(parents=True, exist_ok=True)
    for tool in ['tar'] + p.get('tools', []):
        link = pbin / tool
        if not link.exists():
            os.symlink(T / 'tbin' / tool, link)
    env = {'PATH': ':'.join([str(pbin)] + json.loads(os.environ['GNU_PATHS']) + [os.path.dirname(sys.executable), '/usr/bin', '/bin']), 'STUB_ROOT': str(T),
           'HOME': root or str(T), **(p.get('env') or {})}
    if cmd[:2] == ['python', '-']:
        prog = sys.stdin.read()
        (T / 'pod-python.log').open('a').write(prog + '\n#---\n')
        sys.stdout.write(p.get('pythonReply', '{}') + '\n'); sys.exit(0)
    if cmd and cmd[0] == 'node' and '-' in cmd and os.environ.get('STUB_NODE_MP_REPLY'):
        prog = sys.stdin.read()
        if 'MEMPALACE' in prog or 'mempalace' in prog:
            sys.stdout.write(os.environ['STUB_NODE_MP_REPLY'] + '\n'); sys.exit(0)
        stdin_data = prog
        r = subprocess.run(cmd, env=env, input=stdin_data, text=True, cwd=root or None)
        sys.exit(r.returncode)
    stdin = None if '-i' in a[:a.index('--')] else subprocess.DEVNULL
    r = subprocess.run(cmd, env=env, stdin=stdin, cwd=root or None)
    sys.exit(r.returncode)
sys.exit(0)
"""
)

POD_TOOLS = {
    # GNU tar in the pod images; bsdtar on a Mac seat knows no --ignore-failed-read and reads the rest the same way
    "tar": '#!/usr/bin/env bash\nargs=(); for x in "$@"; do [ "$x" = --ignore-failed-read ] || [[ "$x" == --warning=* ]] || args+=("$x"); done\n'
    'for t in /opt/homebrew/opt/gnu-tar/libexec/gnubin/tar /usr/bin/tar /bin/tar; do [ -x "$t" ] && exec "$t" "${args[@]}"; done\nexit 127\n',
    "pg_dump": COMMON
    + r"""
log(f"pg_dump dsn={'url' if len(sys.argv) > 4 else 'env'} host={os.environ.get('PGHOST', '')}")
sys.stdout.write('-- dump\n\\restrict abc\nCREATE TABLE public.items (id int);\nGRANT ALL ON SCHEMA public TO azure_pg_admin;\nCOPY public.items (id) FROM stdin;\n1\n\\.\n')
""",
    "mysqldump": COMMON
    + r"""
log(f"mysqldump pw={'set' if os.environ.get('MYSQL_PWD') else 'unset'} args={' '.join(x for x in sys.argv[1:])}")
sys.stdout.write('CREATE TABLE `et1_migrations` (id int);\n')
""",
    "kcadm": COMMON
    + r"""
a = sys.argv[1:]
log('kcadm ' + ' '.join(x for i, x in enumerate(a) if x != '--password' and (i == 0 or a[i - 1] != '--password')))
if a[0] == 'config':
    sys.exit(0)
what = a[1]
fields = opt(a, '--fields')
if what.startswith('realms/'):
    print(json.dumps({'realm': what.split('/', 1)[1], 'displayName': 'Example Tenant'}))
elif what == 'clients':
    print(json.dumps([{'clientId': 'account'}, {'clientId': 'planka', 'secret': 'x', 'redirectUris': ['https://alpha-boards.src.example/oidc-callback'], 'webOrigins': ['https://alpha-boards.src.example']},
                      {'clientId': 'pulse', 'redirectUris': ['https://alpha-pulse.src.example/*'], 'publicClient': False}]))
elif what == 'groups':
    if '--format' in a:
        print('g1,pulse-admins'); print('g2,finance')
    else:
        print(json.dumps([{'id': 'g1', 'name': 'pulse-admins'}, {'id': 'g2', 'name': 'finance', 'subGroups': [{'name': 'ap'}]}]))
elif what == 'roles':
    print('[]')
elif what == 'users':
    print(json.dumps([{'username': 'owner', 'email': 'Owner@Example.test', 'firstName': 'Ow', 'enabled': True},
                      {'username': 'service-account-x', 'enabled': True}, {'username': 'gone', 'email': 'gone@example.test', 'enabled': False}]))
elif what.startswith('groups/') and what.endswith('/members'):
    gid = what.split('/')[1]
    print(json.dumps([{'username': 'owner', 'email': 'owner@example.test'}] if gid == 'g1' else []))
""",
}


def write(path, body):
    path.write_text(body)
    path.chmod(stat.S_IRWXU)


class Harness:
    """A temporary operator seat: stub CLIs first on PATH, an empty MIGRATE_HOME, fleet checkouts and stores."""

    def __init__(self, test):
        self.tmp = Path(tempfile.mkdtemp())
        test.addCleanup(shutil.rmtree, self.tmp, True)
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        tbin = self.tmp / "tbin"
        tbin.mkdir()
        for name, body in {
            "az": AZ,
            "azcopy": AZCOPY,
            "gcloud": GCLOUD,
            "kubectl": KUBECTL,
            "curl": CURL,
            "gh": GH,
        }.items():
            write(self.bin / name, body)
        for name, body in POD_TOOLS.items():
            write(tbin / name, body)
        write(self.bin / "sleep", "#!/usr/bin/env bash\nexit 0\n")
        for d in ("kv", "blob", "gcs", "sm"):
            (self.tmp / d).mkdir()
        self.log = self.tmp / "calls.log"
        self.log.write_text("")
        self.fleet = self.tmp / "fleet"
        self.source_fleet = self.tmp / "source-fleet"
        gnu = [p for p in GNU if os.path.isdir(p)]
        node = shutil.which("node") or "/opt/homebrew/Cellar/node/26.10.0_1/bin/node"
        path = (
            [str(self.bin)]
            + gnu
            + [os.path.dirname(node)]
            + os.environ["PATH"].split(":")
        )
        self.fixture = {
            "contexts": {
                str(self.tmp / "target.kubeconfig"): "target",
                str(self.tmp / "source.kubeconfig"): "source",
            },
            "clusters": {"target": {"namespaces": {}}, "source": {"namespaces": {}}},
        }
        self.env = {
            **os.environ,
            "PATH": ":".join(path),
            "STUB_ROOT": str(self.tmp),
            "GNU_PATHS": json.dumps(gnu),
            "MIGRATE_HOME": str(self.tmp / "migrate"),
            "FLEET_DIR": str(self.fleet),
            "SOURCE_FLEET_DIR": str(self.source_fleet),
            "AXLE_KUBECONFIG": str(self.tmp / "target.kubeconfig"),
            "SOURCE_KUBECONFIG": str(self.tmp / "source.kubeconfig"),
            "AXLE_CLOUDSDK_CONFIG": str(self.tmp / "gcloud-axle"),
            "SOURCE_CLOUDSDK_CONFIG": str(self.tmp / "gcloud-source"),
            "SOURCE_PROJECT": "src-proj",
            "AXLE_PROJECT": "axle-proj",
            "AXLE_AZURE_PREFIX": "ax1",
            "AXLE_DOMAIN": "tgt.example",
            "AXLE_CLOUD_PROVIDER": "gcp",
            "TS": "20261023T120000Z",
        }
        (self.tmp / "migrate").mkdir()

    # ---- stores ------------------------------------------------------------------------------------------------
    def kv_put(self, vault, name, value):
        (self.tmp / "kv" / vault).mkdir(parents=True, exist_ok=True)
        (self.tmp / "kv" / vault / name).write_text(value)

    def kv(self, vault, name):
        p = self.tmp / "kv" / vault / name
        return p.read_text() if p.exists() else None

    def tenant_vault(self, slug="alpha", prefix="ax1"):
        import hashlib

        return f"kv-{prefix}-t-{hashlib.sha1(slug.encode()).hexdigest()[:8]}"

    def blob(self, account, container, key=None):
        p = self.tmp / "blob" / account / container
        return p / key if key else p

    def gcs(self, bucket, key=None):
        p = self.tmp / "gcs" / bucket
        return p / key if key else p

    def sm_put(self, project, name, value):
        (self.tmp / "sm" / project).mkdir(parents=True, exist_ok=True)
        (self.tmp / "sm" / project / name).write_text(value)

    # ---- clusters ----------------------------------------------------------------------------------------------
    def namespace(self, cluster, ns):
        return self.fixture["clusters"][cluster]["namespaces"].setdefault(
            ns, {"pods": []}
        )

    def add_pod(self, cluster, ns, **pod):
        self.namespace(cluster, ns)["pods"].append(pod)

    def save_fixture(self):
        (self.tmp / "kube.json").write_text(json.dumps(self.fixture))

    def calls(self):
        return self.log.read_text()

    # ---- run ---------------------------------------------------------------------------------------------------
    def run(self, script, *args, env=None, timeout=180, stdin=None):
        self.save_fixture()
        e = {**self.env, **(env or {})}
        cmd = (
            ["bash", str(MIGRATE / script), *args]
            if script.endswith(".sh")
            else ["python3", str(MIGRATE / script), *args]
        )
        return subprocess.run(
            cmd,
            env=e,
            stdin=stdin if stdin is not None else subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    def bash(self, snippet, env=None):
        """Runs a bash snippet with lib/common.sh and lib/objects.sh sourced (slug alpha)."""
        self.save_fixture()
        prog = (
            f'set -euo pipefail\n. "{MIGRATE}/lib/common.sh"\n. "{MIGRATE}/lib/objects.sh"\nrequire_slug alpha >/dev/null\n'
            + snippet
        )
        return subprocess.run(
            ["bash", "-c", prog, "stub"],
            env={**self.env, **(env or {})},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=120,
        )


def write_yaml(path, data, header=""):
    import yaml

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(header + yaml.safe_dump(data, sort_keys=False))

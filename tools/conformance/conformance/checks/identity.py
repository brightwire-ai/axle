"""secrets-isolation, identity-tokens, objects-roundtrip: the A1-A3 provider contracts, proven from inside the pods.

Provider branches live only here and in context.secret(): Key Vault vs Secret Manager URLs, Entra vs metadata tokens.
"""

import json
import re
import urllib.parse

from .. import probes
from ..context import CheckError, Skip, long_running_containers, tenant_vault
from . import check

SIDECAR = "sidecar"
GATEWAY_SELECTOR = "axle.dev/component=gateway"
CONTROL_API_SELECTOR = "app.kubernetes.io/name=control-api"


def _sidecar_pod(ctx, slug=None, ns=None):
    ns = ns or ctx.fleet.namespace(slug)
    pod = ctx.find_pod(ns, GATEWAY_SELECTOR, SIDECAR)
    if not pod:
        raise CheckError(f"no Running gateway pod with a sidecar container in {ns}")
    return ns, pod


def _control_api_pod(ctx):
    pod = ctx.find_pod(ctx.platform_ns, CONTROL_API_SELECTOR, "control-api")
    if not pod:
        raise CheckError(f"no Running control-api pod in {ctx.platform_ns}")
    return ctx.platform_ns, pod


def _image_pin(ctx, ns, pod, container):
    """<image>@<short digest> of a long-running container, for SKIP reasons."""
    p = ctx.kjson("get", "pod", "-n", ns, pod, missing_ok=True) or {}
    image = next(
        (
            c.get("image", "")
            for c in long_running_containers(p)
            if c.get("name") == container
        ),
        "",
    )
    repo, _, digest = image.partition("@")
    name = repo.rsplit("/", 1)[-1] or "?"
    return f"{name}@{digest[:19]}" if digest else name


def _old_image(ctx, ns, pod, container, kind, objects=False):
    """None when the image carries the A2 identity (and A3 objects) modules the node probe imports, else the SKIP
    reason. Images built before plan units A2/A3 have neither file; the probe would only fail on the import."""
    paths = [probes.MODULES[kind]["identity"]] + (
        [probes.MODULES[kind]["objects"]] if objects else []
    )
    script = "for f in " + " ".join(paths) + '; do [ -f "$f" ] || echo "$f"; done'
    r = ctx.pod_exec(ns, pod, container, ["sh", "-c", script], timeout=30)
    if not r.ok:
        raise CheckError(
            f"{ns}/{pod}:{container}: cannot look for the A2/A3 modules: {r.brief(160)}"
        )
    missing = [ln.strip() for ln in (r.out or "").splitlines() if ln.strip()]
    if not missing:
        return None
    return (
        f"image predates the A2/A3 contract (release {_image_pin(ctx, ns, pod, container)}): "
        f"{ns}/{pod}:{container} has no {', '.join(missing)}"
    )


def _store_url(ctx, ns):
    """Key Vault vaultUrl (azure) or Secret Manager project (gcp) of a tenant namespace's SecretStore."""
    for s in ctx.items("secretstore", "-n", ns, missing_ok=True):
        p = (s.get("spec") or {}).get("provider") or {}
        if ctx.provider == "azure" and (p.get("azurekv") or {}).get("vaultUrl"):
            return p["azurekv"]["vaultUrl"].rstrip("/")
        if ctx.provider == "gcp" and (p.get("gcpsm") or {}).get("projectID"):
            return p["gcpsm"]["projectID"]
    return ""


def _secret_url(ctx, store, logical):
    """REST URL that reads one secret value with a bearer token."""
    if ctx.provider == "azure":
        m = re.fullmatch(
            r"(tenant|platform)--(?:[a-z][a-z0-9-]+--)?([A-Z][A-Z0-9_]+)", logical
        )
        group = re.fullmatch(r"platform--([a-z][a-z0-9-]+)--[A-Z0-9_]+", logical)
        name = (
            f"platform--{group[1]}--{m[2].replace('_', '-')}"
            if group
            else f"tenant--{m[2].replace('_', '-')}"
        )
        return f"{store}/secrets/{name}?api-version=7.4"
    return f"https://secretmanager.googleapis.com/v1/projects/{store}/secrets/{urllib.parse.quote(logical)}/versions/latest:access"


@check(
    "secrets-isolation",
    "A token minted for tenant A's sidecar identity cannot read tenant B's or the platform's secrets, "
    "and the platform ClusterSecretStore is unusable from a tenant namespace",
    requires=("kubectl", "tenant"),
)
def secrets_isolation(ctx, rec):
    fl = ctx.fleet
    a = ctx.tenants[0]
    others = [t for t in ctx.tenants[1:] + fl.tenants() if t != a]
    b = others[0] if others else None

    # 1. the platform store admits no tenant namespace
    store = ctx.kjson("get", "clustersecretstore", fl.platform_store, missing_ok=True)
    if not store:
        rec.bad(f"ClusterSecretStore {fl.platform_store} not found")
    else:
        conds = (store.get("spec") or {}).get("conditions") or []
        if not conds:
            rec.bad(
                f"ClusterSecretStore {fl.platform_store} has no spec.conditions: every namespace may use it"
            )
        else:
            ns_obj = ctx.kjson(
                "get", "namespace", fl.namespace(a), missing_ok=True
            ) or {"metadata": {"name": fl.namespace(a), "labels": {}}}
            if _store_admits(conds, ns_obj):
                rec.bad(
                    f"ClusterSecretStore {fl.platform_store} conditions admit tenant namespace {fl.namespace(a)}"
                )
            else:
                rec.ok(
                    f"ClusterSecretStore {fl.platform_store} conditions do not admit {fl.namespace(a)}"
                )
    ns = ctx.scratch_namespace()
    es = {
        "apiVersion": "external-secrets.io/v1",
        "kind": "ExternalSecret",
        "metadata": {"name": "conformance-cluster-store"},
        "spec": {
            "secretStoreRef": {"kind": "ClusterSecretStore", "name": fl.platform_store},
            "target": {"name": "conformance-cluster-store"},
            "data": [
                {
                    "secretKey": "x",
                    "remoteRef": {"key": "platform--control-api--HUB_TOKEN"},
                }
            ],
        },
    }
    r = ctx.kubectl(
        "create",
        "--dry-run=server",
        "-n",
        ns,
        "-f",
        "-",
        input=json.dumps(es),
        timeout=60,
    )
    if r.ok:
        rec.bad(
            f"an ExternalSecret referencing ClusterSecretStore {fl.platform_store} was ACCEPTED in tenant namespace {ns}"
        )
    elif (
        "ClusterSecretStore" in (r.err or "")
        or "SecretStore" in (r.err or "")
        or "denied" in (r.err or "")
    ):
        rec.ok(
            f"ExternalSecret on the ClusterSecretStore refused in {ns}: {r.brief(160)}"
        )
    else:
        rec.bad(f"ExternalSecret dry run failed for another reason: {r.brief(200)}")

    # 2. tenant A's identity against tenant B's and the platform's secrets, from A's sidecar
    a_ns, pod = _sidecar_pod(ctx, a)
    targets = []
    own = _store_url(ctx, a_ns)
    if own:
        targets.append(
            {
                "label": f"own ({a}) GATEWAY_AUTH_TOKEN",
                "url": _secret_url(ctx, own, f"tenant--{a}--GATEWAY_AUTH_TOKEN"),
                "expect": "any",
            }
        )
    if b:
        b_store = _store_url(ctx, fl.namespace(b))
        if not b_store and ctx.provider == "azure":
            b_store = f"https://{tenant_vault(ctx.azure_prefix(), b)}.vault.azure.net"
        if not b_store and ctx.provider == "gcp":
            b_store = own or ctx.gcp_project()
        targets.append(
            {
                "label": f"tenant {b} GATEWAY_AUTH_TOKEN",
                "url": _secret_url(ctx, b_store, f"tenant--{b}--GATEWAY_AUTH_TOKEN"),
                "expect": "deny",
            }
        )
    else:
        rec.note(
            "only one tenant in the fleet: the cross-tenant read is not tested, the platform read is"
        )
    if ctx.provider == "azure":
        url = (((store or {}).get("spec") or {}).get("provider") or {}).get(
            "azurekv", {}
        ).get("vaultUrl", "").rstrip(
            "/"
        ) or f"https://kv-{ctx.azure_prefix()}-platform.vault.azure.net"
    else:
        url = (
            (((store or {}).get("spec") or {}).get("provider") or {})
            .get("gcpsm", {})
            .get("projectID")
            or own
            or ctx.gcp_project()
        )
    targets.append(
        {
            "label": "platform control-api HUB_TOKEN",
            "url": _secret_url(ctx, url, "platform--control-api--HUB_TOKEN"),
            "expect": "deny",
        }
    )
    old = _old_image(ctx, a_ns, pod, SIDECAR, "sidecar")
    if old:
        rec.skip(
            f"{a}'s sidecar identity against other tenants' and the platform's secrets: {old}"
        )
        return
    out = ctx.pod_node(a_ns, pod, SIDECAR, probes.secret_read_node("sidecar", targets))
    if out.get("setupError") or out.get("tokenError"):
        rec.bad(
            f"{a_ns}/{pod}: no secrets-scope token for the sidecar identity: {out.get('setupError') or out.get('tokenError')}"
        )
        return
    by_label = {t["label"]: t for t in targets}
    for res in out.get("results") or []:
        t = by_label.get(res["label"], {})
        st = res.get("status")
        if t.get("expect") == "any":
            rec.note(
                f"{res['label']}: HTTP {st} (information: the sidecar identity's own vault access)"
            )
        elif st in (401, 403):
            rec.ok(f"{res['label']}: denied HTTP {st} for {a}'s sidecar identity")
        elif st is None:
            rec.bad(
                f"{res['label']}: no answer ({res.get('error', '')}); the denial is not proven"
            )
        else:
            rec.bad(
                f"{res['label']}: HTTP {st} for {a}'s sidecar identity (expected 401/403)"
            )
    rec.summary = (
        rec.summary
        or f"{a}'s sidecar identity denied on {'tenant ' + b + ' and ' if b else ''}the platform secrets"
    )


def _store_admits(conditions, ns_obj):
    """External Secrets ClusterSecretStore spec.conditions: a namespace may use the store when ANY condition matches."""
    name = ns_obj["metadata"]["name"]
    labels = ns_obj["metadata"].get("labels") or {}
    for c in conditions:
        if name in (c.get("namespaces") or []):
            return True
        if any(re.search(rx, name) for rx in c.get("namespaceRegexes") or []):
            return True
        sel = c.get("namespaceSelector")
        if sel is not None and _selector_matches(sel, labels):
            return True
    return False


def _selector_matches(sel, labels):
    for k, v in (sel.get("matchLabels") or {}).items():
        if labels.get(k) != v:
            return False
    for e in sel.get("matchExpressions") or []:
        k, op, vals = e.get("key"), e.get("operator"), e.get("values") or []
        if op == "In" and labels.get(k) not in vals:
            return False
        if op == "NotIn" and labels.get(k) in vals:
            return False
        if op == "Exists" and k not in labels:
            return False
        if op == "DoesNotExist" and k in labels:
            return False
    return True


def _probe_identity(ctx, ns, pod, container, kind, scopes):
    """The probe's JSON, or {'skip': reason} when the image has neither curl nor the A2 module."""
    if ctx.pod_has(ns, pod, container, "bash", "curl"):
        r = ctx.pod_exec(
            ns,
            pod,
            container,
            ["bash", "-s"],
            input=probes.identity_shell(scopes),
            timeout=60,
        )
        line = next(
            (ln for ln in reversed((r.out or "").splitlines()) if ln.startswith("{")),
            "",
        )
        try:
            return json.loads(line)
        except ValueError as e:
            raise CheckError(
                f"{ns}/{pod}:{container}: identity-token.sh gave no result: {r.brief(160)}"
            ) from e
    old = _old_image(ctx, ns, pod, container, kind)
    if old:
        return {"skip": old}
    return ctx.pod_node(ns, pod, container, probes.identity_node(kind, scopes))


def _mcp_jwt(ctx, rec, label, ns, pod):
    """The sidecar's tenant MCP JWT (services/sidecar mcpjwt.js): minted by the Control API (controlApi.tenantJwt) and
    accepted by the governed gateway (governedGateway.tenantJwt) through the loopback proxy the tenant's mcp.local.json5
    points at. Without it every governed MCP server of that gateway fails to start while the sidecar only warns once a
    minute (EC 2026-10-30, both flags off on a generated Azure hub)."""
    out = ctx.pod_node(ns, pod, SIDECAR, probes.mcp_jwt_node())
    if out.get("statusError"):
        rec.bad(
            f"{label} ({ns}/{pod}): sidecar /status unreadable: {out['statusError']}"
        )
        return
    j = out.get("mcpJwt")
    if j is None:
        rec.skip(
            f"{label}: the sidecar reports no mcpJwt status (release {_image_pin(ctx, ns, pod, SIDECAR)})"
        )
        return
    if not j.get("enabled"):
        rec.note(
            f"{label}: the sidecar does not mint tenant MCP JWTs (sidecar.mcpJwt.enabled false or no Control API "
            "token): governed MCP entries on its loopback proxy cannot work"
        )
        return
    err = j.get("lastError") or {}
    if err or not j.get("expiresAt"):
        why = err.get("error") or "no token fetched yet"
        hint = (
            " (controlApi.tenantJwt.enabled and platform--control-api--TENANT_JWT_SIGNING_KEY)"
            if err.get("status") == 503
            else ""
        )
        rec.bad(f"{label}: no tenant MCP JWT: {why}{hint}")
        return
    p = out.get("proxy") or {}
    st = p.get("status")
    if st is None and not p:
        rec.ok(
            f"{label}: tenant MCP JWT until {j['expiresAt']} (no loopback proxy to try)"
        )
    elif st == 401:
        rec.bad(
            f"{label}: the governed gateway refused the tenant MCP JWT on /mcp/{p.get('server')}: {p.get('reason')} "
            "(governedGateway.tenantJwt.enabled and platform--control-api--TENANT_JWT_PUBLIC_KEY)"
        )
    elif st is None or st == 502 or (st == 503 and p.get("code") == -32010):
        rec.bad(
            f"{label}: the loopback JWT proxy did not reach the governed gateway on /mcp/{p.get('server')}: "
            f"HTTP {st} {p.get('reason') or ''}".rstrip()
        )
    else:
        rec.ok(
            f"{label}: tenant MCP JWT until {j['expiresAt']}; the governed gateway authenticated it "
            f"(tools/list /mcp/{p.get('server')} through the loopback proxy: HTTP {st})"
        )


@check(
    "identity-tokens",
    "axle_identity_token objects|secrets (A2 contract) succeeds in a tenant sidecar and in the control-api pod; "
    "each tenant sidecar and the hub sidecar hold a tenant MCP JWT the governed gateway accepts",
    requires=("kubectl", "tenant"),
)
def identity_tokens(ctx, rec):
    scopes = ("objects", "secrets")
    places = [
        (f"tenant {t} sidecar", *_sidecar_pod(ctx, t), SIDECAR, "sidecar")
        for t in ctx.tenants
    ]
    places.append(
        ("hub control-api", *_control_api_pod(ctx), "control-api", "control-api")
    )
    for label, ns, pod, container, kind in places:
        out = _probe_identity(ctx, ns, pod, container, kind, scopes)
        if out.get("skip"):
            rec.skip(f"{label}: {out['skip']}")
            continue
        if out.get("setupError"):
            rec.bad(f"{label} ({ns}/{pod}): identity setup failed: {out['setupError']}")
            continue
        if out.get("provider") != ctx.provider:
            rec.bad(
                f"{label}: the pod runs AXLE_CLOUD_PROVIDER={out.get('provider')}, the run is --provider {ctx.provider}"
            )
        for r in out.get("results") or []:
            if r.get("ok"):
                c = r.get("claims") or {}
                who = f" aud {c.get('aud')} appid {c.get('appid')}" if c else ""
                rec.ok(
                    f"{label}: {r['scope']} token ({r.get('length')} chars, via {out.get('via')}){who}"
                )
            else:
                rec.bad(
                    f"{label}: {r['scope']} token failed: {r.get('error', 'empty token')}"
                )
    jwt_places = [
        (label, ns, pod) for label, ns, pod, _, kind in places if kind == "sidecar"
    ]
    try:
        jwt_places.append(
            ("hub sidecar", *_sidecar_pod(ctx, ns=ctx.fleet.hub_namespace))
        )
    except CheckError as e:
        rec.note(f"hub sidecar tenant MCP JWT not tested: {e}")
    for label, ns, pod in jwt_places:
        _mcp_jwt(ctx, rec, label, ns, pod)
    rec.summary = (
        rec.summary
        or f"objects and secrets tokens in {len(places)} pods; tenant MCP JWTs in {len(jwt_places)} sidecars"
    )


def _roundtrip(ctx, rec, label, ns, pod, container, kind, base):
    url = f"{base.rstrip('/')}/conformance/{ctx.run_id}.txt"
    payload = f"axle-conformance {ctx.run_id} {label}\n"
    if ctx.pod_has(ns, pod, container, "bash", "curl"):
        r = ctx.pod_exec(
            ns,
            pod,
            container,
            ["bash", "-s"],
            input=probes.objects_shell(url, payload),
            timeout=90,
        )
        line = next(
            (ln for ln in reversed((r.out or "").splitlines()) if ln.startswith("{")),
            "",
        )
        try:
            out = json.loads(line)
        except ValueError as e:
            raise CheckError(
                f"{label}: axle-objects.sh gave no result: {r.brief(160)}"
            ) from e
    else:
        old = _old_image(ctx, ns, pod, container, kind, objects=True)
        if old:
            rec.skip(f"{label} round trip: {old}")
            return
        out = ctx.pod_node(ns, pod, container, probes.objects_node(kind, url, payload))
    if out.get("setupError"):
        rec.bad(f"{label}: objects setup failed: {out['setupError']}")
        return
    steps = out.get("steps") or []
    failed = [s for s in steps if not s.get("ok")]
    line = ", ".join(
        f"{s['step']} {'ok' if s.get('ok') else 'FAILED'} ({s.get('detail', '')})"
        for s in steps
    )
    (rec.bad if failed or not steps else rec.ok)(
        f"{label} {url} via {out.get('via')}: {line}"
    )


@check(
    "objects-roundtrip",
    "put/stat/get/rm through the A3 objects helper in a tenant sidecar and the hub sidecar; "
    "an overwrite of an existing audit object is refused",
    requires=("kubectl", "tenant"),
)
def objects_roundtrip(ctx, rec):
    fl = ctx.fleet
    for t in ctx.tenants:
        base = fl.spoke_backups_url(t)
        if not base:
            rec.bad(f"tenant {t}: spokes/{t}/values.yaml has no sidecar.backupBucket")
            continue
        ns, pod = _sidecar_pod(ctx, t)
        _roundtrip(ctx, rec, f"tenant {t} sidecar", ns, pod, SIDECAR, "sidecar", base)
    hub_base = fl.hub_backups_url
    if hub_base:
        try:
            ns, pod = _sidecar_pod(ctx, ns=fl.hub_namespace)
            _roundtrip(ctx, rec, "hub sidecar", ns, pod, SIDECAR, "sidecar", hub_base)
        except CheckError as e:
            rec.bad(f"hub: {e}")
    else:
        rec.note(
            "hub/agents-values.yaml has no sidecar.backupBucket: the hub round trip is not run"
        )

    # audit: a recent audit object the Control API recorded (hub stream, else the first tenant's), rewritten with
    # its own bytes, so nothing changes even if the store wrongly accepts the write
    uri = None
    for slug in ["hub", *ctx.tenants]:
        try:
            rows = ctx.api_json(
                "GET", f"/api/tenants/{slug}/audit", query={"limit": 20}
            )
        except Skip as e:
            rec.note(f"audit overwrite not tested: {e}")
            return
        except CheckError as e:
            rec.note(f"audit stream {slug}: {e}")
            continue
        rows = (
            rows
            if isinstance(rows, list)
            else rows.get("items") or rows.get("events") or []
        )
        uri = next((r.get("objectUri") for r in rows if r.get("objectUri")), None)
        if uri:
            break
    if not uri:
        # A fresh install may have written no audit event yet (U17): append one probe event and use its object.
        for slug in ["hub", *ctx.tenants]:
            try:
                row = ctx.api_json(
                    "POST",
                    f"/api/tenants/{slug}/audit",
                    body={
                        "event": "conformance.objects-probe",
                        "subject": ctx.run_id,
                        "data": {},
                    },
                )
            except (Skip, CheckError) as e:
                rec.note(f"audit probe {slug}: {e}")
                continue
            uri = row.get("objectUri")
            if uri:
                rec.note(f"audit: no recent object, appended probe event to {slug}")
                break
            rec.note(
                f"audit probe {slug}: the Control API stored the event without an object (see its log: "
                '"audit object write failed")'
            )
    if not uri:
        rec.bad(
            "no audit row carries an objectUri, not even a probe event (the audit object stream is off or cannot "
            "write: controlApi.audit.bucketTemplate and the Control API identity on the audit containers)"
        )
        return
    ns, pod = _control_api_pod(ctx)
    old = _old_image(ctx, ns, pod, "control-api", "control-api", objects=True)
    if old:
        rec.skip(f"audit overwrite: {old}")
        return
    out = ctx.pod_node(ns, pod, "control-api", probes.audit_node(uri))
    if out.get("setupError"):
        rec.bad(f"audit: objects setup failed in control-api: {out['setupError']}")
        return
    for s in out.get("steps") or []:
        (rec.ok if s.get("ok") else rec.bad)(
            f"audit {uri.rsplit('/', 1)[-1]}: {s['step']}: {s.get('detail', '')}"
        )
    rec.summary = rec.summary or "round trips clean; audit overwrite refused"

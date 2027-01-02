"""edge-certificates and keycloak-brokering: what a person reaches from outside, and Keycloak through both paths."""

import concurrent.futures
import urllib.parse

from .. import probes
from ..context import CheckError
from . import check

MIN_DAYS = 14
# The resource names the API servers serve: GKE's CRD plural is healthcheckpolicies, AGC's is the singular
# healthcheckpolicy (kubectl api-resources --api-group=alb.networking.azure.io; EC, C1: "healthcheckpolicies" is
# refused, so every backend looked uncovered).
HCP = {
    "gke": "healthcheckpolicies.networking.gke.io",
    "agc": "healthcheckpolicy.alb.networking.azure.io",
}


def _san_matches(host, sans):
    for s in sans:
        s = s.lower()
        if s == host or (
            s.startswith("*.")
            and host.endswith(s[1:])
            and host.count(".") == s.count(".")
        ):
            return True
    return False


def _probe_host(ctx, host):
    lines = []
    t = ctx.net.tls(host, 443, timeout=min(15, ctx.remaining()))
    if not t.get("ok"):
        return False, [f"{host}: TLS {t.get('error')}"]
    good = True
    if not _san_matches(host, t.get("san") or []):
        good = False
        lines.append(f"{host}: certificate SAN {t.get('san')} does not cover the host")
    days = t.get("daysLeft", 0)
    if days <= MIN_DAYS:
        good = False
        lines.append(
            f"{host}: certificate expires {t.get('notAfter')} ({days:.0f} days, need > {MIN_DAYS})"
        )
    r = ctx.net.request(
        "GET", f"http://{host}/", timeout=min(15, ctx.remaining()), follow=False
    )
    loc = r.headers.get("location", "")
    if r.status in (301, 302, 307, 308) and loc.startswith(f"https://{host}"):
        redirect = f"http->https {r.status}"
    else:
        good = False
        redirect = f"http answered {r.status if r.status is not None else r.error} {loc[:80]}".strip()
        lines.append(f"{host}: no http->https redirect ({redirect})")
    if good:
        lines.append(
            f"{host}: TLS {t.get('version')}, issuer {t.get('issuer')}, {days:.0f} days left, {redirect}"
        )
    return good, lines


@check(
    "edge-certificates",
    "Every hostname in the fleet: verified TLS handshake, SAN match, more than 14 days of validity, "
    "http->https redirect; every HTTPRoute backend has a HealthCheckPolicy for the edge flavour",
    requires=(),
)
def edge_certificates(ctx, rec):
    hosts = ctx.fleet.hostnames()
    if not hosts:
        rec.bad(
            "the fleet declares no hostname (hub/values.yaml, spokes/*/values.yaml, modules.yaml)"
        )
        return
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda hw: (hw, _probe_host(ctx, hw[0])), hosts))
    good = 0
    for (_host, where), (ok, lines) in results:
        for ln in lines:
            (rec.ok if ok else rec.bad)(f"{ln} [{where}]" if not ok else ln)
        good += ok
    rec.summary = (
        f"{good} of {len(hosts)} hostnames clean"
        if good < len(hosts)
        else f"{len(hosts)} hostnames: TLS, SAN, > {MIN_DAYS} days, redirect"
    )

    flavor = ctx.fleet.edge_flavor
    if flavor == "ngf":
        rec.note(
            "edge flavour ngf: NGINX Gateway Fabric has no HealthCheckPolicy (upstream checks are passive); not checked"
        )
        return
    if not ctx.have("kubectl"):
        rec.note("kubectl is not installed: HealthCheckPolicy coverage not checked")
        return
    routes = ctx.items("httproute", "-A", missing_ok=True)
    backends = set()
    for r in routes:
        rns = r["metadata"]["namespace"]
        for rule in (r.get("spec") or {}).get("rules") or []:
            for b in rule.get("backendRefs") or []:
                if b.get("kind", "Service") == "Service" and not b.get("group"):
                    backends.add((b.get("namespace") or rns, b["name"]))
    policies = ctx.items(HCP[flavor], "-A", missing_ok=True)
    covered = {
        (
            p["metadata"]["namespace"],
            ((p.get("spec") or {}).get("targetRef") or {}).get("name"),
        )
        for p in policies
    }
    missing = sorted(backends - covered)
    for ns, name in missing:
        rec.bad(
            f"Service {ns}/{name} is an HTTPRoute backend without a {HCP[flavor].split('.', 1)[0]} ({flavor})"
        )
    if missing:
        rec.summary += f"; {len(missing)} route backends without a HealthCheckPolicy"
    else:
        rec.ok(
            f"{len(backends)} HTTPRoute backends, each with a {HCP[flavor]} ({flavor})"
        )


def _kcadm_brokers(ctx, ns, pod, realm):
    script = (
        "set -eu; "
        'DIR=$(mktemp -d /tmp/kcadm.XXXXXX); chmod 700 "$DIR"; '
        'CFG="$DIR/kcadm.config"; K=/opt/keycloak/bin/kcadm.sh; '
        'U="${KEYCLOAK_ADMIN:-$KC_BOOTSTRAP_ADMIN_USERNAME}"; '
        'P="${KEYCLOAK_ADMIN_PASSWORD:-$KC_BOOTSTRAP_ADMIN_PASSWORD}"; '
        'cleanup() { rm -rf "$DIR"; }; trap cleanup EXIT; '
        'KC_CLI_PASSWORD="$P" "$K" config credentials --server http://localhost:8080 '
        '--realm master --user "$U" --config "$CFG" >/dev/null 2>&1 '
        "|| { echo LOGIN_FAILED; exit 0; }; "
        '"$K" get identity-provider/instances -r "$1" --fields alias,enabled '
        '--format csv --noquotes --config "$CFG"'
    )
    r = ctx.kubectl(
        "exec",
        "-n",
        ns,
        pod,
        "--",
        "sh",
        "-c",
        script,
        "kcadm",
        realm,
        timeout=60,
    )
    if "LOGIN_FAILED" in (r.out or ""):
        raise CheckError("kcadm could not log in with the pod admin env")
    if not r.ok:
        raise CheckError(f"kcadm in {ns}/{pod}: {r.brief(160)}")
    out = {}
    for line in (r.out or "").splitlines():
        parts = line.strip().split(",")
        if parts and parts[0]:
            out[parts[0]] = len(parts) < 2 or parts[1] != "false"
    return out


@check(
    "keycloak-brokering",
    "OIDC discovery per realm from outside and (azure) from a pod through split-horizon DNS with an "
    "equal issuer; the expected identity brokers are present; with --login, a declared test user signs in",
    requires=(),
)
def keycloak_brokering(ctx, rec):
    host = ctx.fleet.keycloak_host
    realms = ctx.fleet.realms()
    if not host or not realms:
        rec.bad("hub/values.yaml declares no keycloak.hostname or realmBootstrap")
        return
    disc = {}
    for realm in realms:
        url = f"https://{host}/realms/{realm}/.well-known/openid-configuration"
        r = ctx.net.request("GET", url, timeout=min(15, ctx.remaining()))
        doc = r.json() or {}
        want = f"https://{host}/realms/{realm}"
        if r.status == 200 and doc.get("issuer") == want:
            disc[realm] = doc
            rec.ok(f"{realm}: discovery from outside, issuer {want}")
        else:
            rec.bad(
                f"{realm}: discovery from outside HTTP {r.status if r.status is not None else r.error}, issuer {doc.get('issuer')!r} (want {want})"
            )

    have_kubectl = ctx.have("kubectl")
    if ctx.provider == "azure":
        if not have_kubectl:
            rec.bad(
                "kubectl is not installed: the split-horizon path from a pod is not proven"
            )
        else:
            pod = ctx.find_pod(
                ctx.platform_ns, "app.kubernetes.io/name=control-api", "control-api"
            )
            if not pod:
                rec.bad(
                    f"no control-api pod in {ctx.platform_ns} to resolve {host} from inside"
                )
            else:
                urls = [
                    f"https://{host}/realms/{r}/.well-known/openid-configuration"
                    for r in realms
                ]
                out = ctx.pod_node(
                    ctx.platform_ns, pod, "control-api", probes.discovery_node(urls)
                )
                for res in out.get("results") or []:
                    realm = res["url"].split("/realms/")[1].split("/")[0]
                    want = f"https://{host}/realms/{realm}"
                    if res.get("status") == 200 and res.get("issuer") == want:
                        rec.ok(
                            f"{realm}: discovery from {ctx.platform_ns}/{pod} (split-horizon), issuer equal"
                        )
                    else:
                        rec.bad(
                            f"{realm}: from a pod HTTP {res.get('status')} issuer {res.get('issuer')!r} {res.get('error', '')}".strip()
                        )
    else:
        rec.note("gcp: one public path to Keycloak, no split-horizon to compare")

    if have_kubectl:
        kc = ctx.find_pod(ctx.platform_ns, "app.kubernetes.io/name=keycloak")
        if not kc:
            rec.bad(
                f"no Running Keycloak pod in {ctx.platform_ns}: brokers not checked"
            )
        else:
            for realm, expected in realms.items():
                if not expected:
                    continue
                try:
                    present = _kcadm_brokers(ctx, ctx.platform_ns, kc, realm)
                except CheckError as e:
                    rec.bad(f"{realm}: brokers unreadable: {e}")
                    continue
                miss = [a for a in expected if not present.get(a)]
                (rec.bad if miss else rec.ok)(
                    f"{realm}: brokers {', '.join(expected)}"
                    + (
                        f"; missing or disabled: {', '.join(miss)}"
                        if miss
                        else " present"
                    )
                )
    else:
        rec.note("kubectl is not installed: brokers not checked")

    if ctx.login:
        _login(ctx, rec, host, disc)
    rec.summary = rec.summary or f"{len(realms)} realms discoverable; brokers present"


def _login(ctx, rec, host, disc):
    e = ctx.env
    realm = e.get("AXLE_CONFORMANCE_LOGIN_REALM", "hub")
    client = e.get("AXLE_CONFORMANCE_LOGIN_CLIENT_ID", "")
    user = e.get("AXLE_CONFORMANCE_LOGIN_USERNAME", "")
    password = ctx.secret("AXLE_CONFORMANCE_LOGIN_PASSWORD", "env")
    if not (client and user and password):
        rec.note(
            "--login: no test user declared (AXLE_CONFORMANCE_LOGIN_{REALM,CLIENT_ID,USERNAME,PASSWORD}); sign-in not tested"
        )
        return
    doc = disc.get(realm)
    if not doc:
        rec.bad(f"--login: realm {realm} has no discovery document")
        return
    form = {
        "grant_type": "password",
        "client_id": client,
        "username": user,
        "password": password,
        "scope": "openid",
    }
    secret = ctx.secret("AXLE_CONFORMANCE_LOGIN_CLIENT_SECRET", "env")
    if secret:
        form["client_secret"] = secret
    r = ctx.net.request(
        "POST",
        doc["token_endpoint"],
        headers={"content-type": "application/x-www-form-urlencoded"},
        body=urllib.parse.urlencode(form).encode(),
        timeout=min(20, ctx.remaining()),
    )
    tok = (r.json() or {}).get("access_token") if r.status == 200 else None
    if tok:
        rec.ok(
            f"--login: {user} signed in to {realm} with client {client} (token {len(tok)} chars)"
        )
    else:
        err = (r.json() or {}).get("error", r.error or "")
        rec.bad(f"--login: sign-in of {user} to {realm} failed: HTTP {r.status} {err}")

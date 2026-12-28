"""argo-health, admission, release-pins, secrets-synced."""

import json
import re

from ..context import CheckError, Skip, long_running_containers, long_running_statuses
from ..fleet import DIGEST_REF
from . import check

SETTLE_POLL_SECONDS = 15


@check(
    "argo-health",
    "Every Argo CD Application is Synced and Healthy with no sync operation running or failed "
    "(Control API GET /api/diagnostics/argocd/applications)",
    requires=("control-api",),
)
def argo_health(ctx, rec):
    while True:
        data = ctx.api_json("GET", "/api/diagnostics/argocd/applications")
        apps = data.get("applications") or []
        if not apps:
            rec.bad("the diagnostics route lists no Argo CD Application")
            return
        bad, settling = [], False
        for a in apps:
            sync = (a.get("sync") or {}).get("status", "Unknown")
            health = (a.get("health") or {}).get("status", "Unknown")
            op = a.get("operation") or {}
            phase = op.get("phase") or ""
            if (
                sync == "Synced"
                and health == "Healthy"
                and phase not in ("Running", "Failed", "Error")
            ):
                continue
            settling = settling or phase == "Running" or health == "Progressing"
            why = (
                (a.get("health") or {}).get("message")
                or op.get("message")
                or "; ".join(c.get("message", "") for c in a.get("conditions") or [])
            )
            res = ", ".join(
                f"{r.get('kind')}/{r.get('name')}={r.get('status') or '-'}/{r.get('health') or '-'}"
                for r in (a.get("resources") or [])[:3]
            )
            bad.append(
                f"{a.get('name')}: {sync}/{health}{f' op {phase}' if phase else ''}{f' ({why[:160]})' if why else ''}{f' [{res}]' if res else ''}"
            )
        if not bad:
            rec.ok(f"{len(apps)} applications Synced/Healthy, no wave running")
            rec.summary = f"{len(apps)} applications Synced/Healthy"
            return
        if settling and ctx.remaining() > SETTLE_POLL_SECONDS + 10:
            ctx.sleep(SETTLE_POLL_SECONDS)
            continue
        rec.note(f"{len(apps) - len(bad)} of {len(apps)} applications Synced/Healthy")
        for b in bad:
            rec.bad(b)
        rec.summary = f"{len(bad)} of {len(apps)} applications not Synced/Healthy"
        return


def _deployment(name, image):
    return {
        "apiVersion": "apps/v1",
        "kind": "Deployment",
        "metadata": {"name": name, "labels": {"axle.dev/conformance": "probe"}},
        "spec": {
            "replicas": 0,
            "selector": {"matchLabels": {"app": name}},
            "template": {
                "metadata": {"labels": {"app": name}},
                "spec": {
                    "automountServiceAccountToken": False,
                    "containers": [
                        {
                            "name": "probe",
                            "image": image,
                            "resources": {
                                "requests": {"cpu": "10m", "memory": "16Mi"},
                                "limits": {"cpu": "50m", "memory": "32Mi"},
                            },
                            "securityContext": {
                                "allowPrivilegeEscalation": False,
                                "readOnlyRootFilesystem": True,
                                "runAsNonRoot": True,
                            },
                        }
                    ],
                },
            },
        },
    }


def _dry_run(ctx, ns, manifest):
    """Server-side dry run: admission runs, nothing is persisted. -> (accepted, message)."""
    r = ctx.kubectl(
        "create",
        "--dry-run=server",
        "-n",
        ns,
        "-f",
        "-",
        input=json.dumps(manifest),
        timeout=60,
    )
    return r.ok, (r.err or r.out or "").strip().replace("\n", " ")


def _pinned_example(ctx):
    pins = ctx.fleet.pinned_images()
    allowed = ctx.fleet.allowed_registries
    for repo in sorted(pins):
        if not allowed or any(repo.startswith(p + "/") for p in allowed):
            return f"{repo}@{sorted(pins[repo])[0]}"
    return None


@check(
    "admission",
    "Tenant admission policies reject a :latest image and an image from a foreign registry in a scratch "
    "tenant namespace (server-side dry run); with --drills a deleted image-digest policy comes back by Argo self-heal",
    requires=("kubectl",),
)
def admission(ctx, rec):
    vaps = ctx.items("validatingadmissionpolicies")
    names = sorted(v["metadata"]["name"] for v in vaps)
    digest = [n for n in names if n.endswith("-image-digest-pinned")]
    expected = (
        "-image-digest-pinned",
        "-no-sa-token-automount",
        "-externalsecret-prefix",
        "-no-host-access",
        "-resource-limits",
        "-tenant-namespace-labels",
    )
    missing = [s for s in expected if not any(n.endswith(s) for n in names)]
    if missing:
        rec.bad(
            "ValidatingAdmissionPolicies missing: "
            + ", ".join(f"*{m}" for m in missing)
        )
    else:
        rec.ok(
            f"{len(names)} ValidatingAdmissionPolicies, every axle-platform policy present"
        )
    ns = ctx.scratch_namespace()
    rec.note(f"scratch namespace {ns} (tenant-labelled; deleted at the end of the run)")
    allowed = ctx.fleet.allowed_registries
    good = _pinned_example(ctx)
    base = (
        good.split("@")[0]
        if good
        else (
            allowed[0] + "/axle/conformance"
            if allowed
            else "registry.invalid/axle/conformance"
        )
    )

    ok, msg = _dry_run(ctx, ns, _deployment("conformance-latest", f"{base}:latest"))
    if ok:
        rec.bad(f"a Deployment with {base}:latest was ACCEPTED in {ns}")
    elif ":latest" in msg or "pinned by digest" in msg:
        rec.ok(f":latest rejected: {_axle_msg(msg)}")
    else:
        rec.bad(f":latest rejected for another reason: {msg[:240]}")

    foreign = "foreign.invalid/conformance/probe@sha256:" + "0" * 64
    if allowed:
        ok, msg = _dry_run(ctx, ns, _deployment("conformance-foreign", foreign))
        if ok:
            rec.bad(
                f"a digest-pinned image from foreign.invalid was ACCEPTED (allowedRegistries {allowed})"
            )
        elif "allowed registry" in msg:
            rec.ok(f"foreign registry rejected: {_axle_msg(msg)}")
        else:
            rec.bad(f"foreign registry rejected for another reason: {msg[:240]}")
    elif ctx.provider == "azure":
        rec.bad(
            "admission.imageDigest.allowedRegistries is empty in bootstrap/values/axle-platform.yaml: an Azure fleet must pull only from its own registry (plan unit A6)"
        )
    else:
        rec.note(
            "admission.imageDigest.allowedRegistries is empty (gcp): the foreign-registry rule is not rendered; not tested"
        )

    if good:
        ok, msg = _dry_run(ctx, ns, _deployment("conformance-pinned", good))
        if ok:
            rec.ok(
                f"control: a digest-pinned Deployment from the fleet pins ({good.split('@')[0]}) is admitted"
            )
        else:
            rec.bad(
                f"control: a compliant digest-pinned Deployment was rejected: {msg[:240]}"
            )
    else:
        rec.note(
            "no fleet image pin under allowedRegistries: the admitted-control case is not run"
        )

    rec.summary = (
        rec.summary
        or ":latest and foreign-registry images rejected, a pinned image admitted"
    )
    if not ctx.drills:
        rec.note("VAP self-heal is a --drills step; not run")
        return
    if not digest:
        rec.bad("--drills: no *-image-digest-pinned policy to delete")
        return
    name = digest[0]
    before = ctx.kjson("get", "validatingadmissionpolicy", name)["metadata"]["uid"]
    r = ctx.kubectl(
        "delete", "validatingadmissionpolicy", name, "--wait=true", timeout=60
    )
    if not r.ok:
        rec.bad(f"--drills: delete {name} failed: {r.brief()}")
        return
    rec.note(
        f"--drills: deleted ValidatingAdmissionPolicy {name} (uid {before[:8]}); waiting for Argo self-heal"
    )
    while ctx.remaining() > 15:
        cur = ctx.kjson("get", "validatingadmissionpolicy", name, missing_ok=True)
        if cur and cur["metadata"]["uid"] != before:
            rec.ok(f"--drills: {name} recreated (uid {cur['metadata']['uid'][:8]})")
            ok, msg = _dry_run(
                ctx, ns, _deployment("conformance-latest", f"{base}:latest")
            )
            (rec.ok if not ok else rec.bad)(
                f"--drills: :latest after self-heal {'rejected' if not ok else 'ACCEPTED'}"
            )
            return
        ctx.sleep(10)
    rec.bad(
        f"--drills: {name} was not recreated within the time box (Argo selfHeal off for axle-platform?)"
    )


def _axle_msg(msg):
    m = re.search(r"(axle: [^\n]{0,200})", msg)
    return m[1] if m else msg[:200]


def _running_images(ctx, namespaces):
    """[(ns, pod, container, image, digest)] for app containers and native sidecars.

    A plain init container is not included, including one whose status is ready
    after it has exited.
    """
    out = []
    for ns in namespaces:
        for p in ctx.items(
            "pod", "-n", ns, "--field-selector=status.phase=Running", missing_ok=True
        ):
            specs = {c["name"]: c.get("image", "") for c in long_running_containers(p)}
            for st in long_running_statuses(p):
                image = specs.get(st.get("name"), st.get("image", ""))
                m = re.search(r"(sha256:[0-9a-f]{64})", st.get("imageID") or "")
                out.append(
                    (
                        ns,
                        p["metadata"]["name"],
                        st.get("name"),
                        image,
                        m[1] if m else "",
                    )
                )
    return out


def _repo(image):
    i = image.split("@")[0]
    last = i.rsplit("/", 1)[-1]
    return i.rsplit(":", 1)[0] if ":" in last else i


@check(
    "release-pins",
    "Running image digests equal the fleet pins and every image comes from admission.imageDigest.allowedRegistries",
    requires=("kubectl",),
)
def release_pins(ctx, rec):
    pins = ctx.fleet.pinned_images()
    if not pins:
        raise Skip(
            "the fleet pins no image by digest (no <repo>@sha256 in the fleet values or release-pins.yaml)"
        )
    existing = {n["metadata"]["name"] for n in ctx.items("namespace")}
    namespaces = [
        n
        for n in [ctx.platform_ns, ctx.fleet.hub_namespace]
        + [ctx.fleet.namespace(t) for t in ctx.fleet.tenants()]
        if n in existing
    ]
    running = _running_images(ctx, namespaces)
    allowed = ctx.fleet.allowed_registries
    pinned_n = unpinned = drift = foreign = 0
    for ns, pod, c, image, digest in running:
        repo = _repo(image)
        where = f"{ns}/{pod}:{c}"
        if repo in pins:
            pinned_n += 1
            spec_digest = (
                DIGEST_REF.match(image)["digest"] if DIGEST_REF.match(image) else ""
            )
            run_digest = digest or spec_digest
            if run_digest not in pins[repo]:
                drift += 1
                rec.bad(
                    f"{where} runs {repo}@{run_digest[:19] or '?'}…, the fleet pins {', '.join(d[:19] + '…' for d in sorted(pins[repo]))}"
                )
        else:
            unpinned += 1
        if allowed and not any(image.startswith(p + "/") for p in allowed):
            foreign += 1
            rec.bad(
                f"{where} image {repo} is not under allowedRegistries ({', '.join(allowed)})"
            )
    rec.note(
        f"{len(running)} running containers in {', '.join(namespaces)}: {pinned_n} with a fleet pin, {unpinned} on chart defaults"
    )
    if not allowed:
        (rec.bad if ctx.provider == "azure" else rec.note)(
            "admission.imageDigest.allowedRegistries is empty: registry origin not checked"
        )
    if not drift:
        rec.ok(f"{pinned_n} pinned containers run the pinned digest")
    if allowed and not foreign:
        rec.ok(f"every running image is under {', '.join(allowed)}")
    rec.summary = (
        rec.summary
        or f"{pinned_n} pinned containers match; {len(pins)} pinned repositories"
    )


@check(
    "secrets-synced",
    "Every ExternalSecret, SecretStore and ClusterSecretStore is Ready",
    requires=("kubectl",),
)
def secrets_synced(ctx, rec):
    def ready(o):
        for c in (o.get("status") or {}).get("conditions") or []:
            if c.get("type") == "Ready":
                return (
                    c.get("status") == "True",
                    c.get("reason") or "",
                    (c.get("message") or "")[:160],
                )
        return False, "NoReadyCondition", ""

    total = 0
    for kind, ns_flag in (
        ("clustersecretstores", []),
        ("secretstores", ["-A"]),
        ("externalsecrets", ["-A"]),
    ):
        try:
            items = ctx.items(kind, *ns_flag)
        except CheckError as e:
            rec.bad(f"{kind}: {e}")
            continue
        bad = 0
        absent = 0
        for o in items:
            ok, reason, msg = ready(o)
            m = o["metadata"]
            where = f"{kind[:-1]} {m.get('namespace', '-')}/{m['name']}"
            labels = m.get("labels") or {}
            # Ready=True reason SecretDeleted means the target Secret was never created.
            # An explicitly required credential (axle.dev/credential-required=true) fails.
            # Anything else is reported as not proven, not as a clean Ready.
            if reason == "SecretDeleted":
                absent += 1
                if (
                    str(labels.get("axle.dev/credential-required", "")).lower()
                    == "true"
                ):
                    bad += 1
                    rec.bad(f"{where}: SecretDeleted; required credential is absent")
                else:
                    rec.note(
                        f"{where}: SecretDeleted; credential absent, integration not proven"
                    )
            elif not ok:
                bad += 1
                rec.bad(f"{where}: {reason} {msg}".strip())
        total += len(items)
        ready_n = len(items) - bad - absent
        if not bad:
            rec.ok(
                f"{ready_n} {kind} Ready"
                + (f"; {absent} SecretDeleted noted" if absent else "")
            )
    if total == 0:
        rec.bad(
            "no ExternalSecret or store found (External Secrets Operator not installed?)"
        )
    rec.summary = rec.summary or f"{total} stores and ExternalSecrets Ready"

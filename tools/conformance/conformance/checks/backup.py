"""backup-restore: the planka module's backup hook run as a Job, then restore.sh --verify-only on its object.

The Job is built from the module's own hook pod template. The cluster first: the live `module-planka-backup` Job, which
Argo's last sync left in the module namespace for ttlSecondsAfterFinished (24 h); Argo keeps no rendered manifest
anywhere else in the cluster. Otherwise the chart is rendered with helm from the Argo Application source, its
`$fleet/...` valueFiles read from the --fleet checkout; a private OCI chart registry gets a `helm registry login`
with the provider token (gcloud access token on gcp, `az acr login --expose-token` on azure) in a throwaway registry
config that is logged out and deleted afterwards. When neither works the check SKIPs and says why. Scripts
come from the deployed hooks ConfigMap, so this proves the release that is running. The verify Job carries no
database environment at all, so even a restore.sh without --verify-only stops before touching the database; the
deployed script is checked for the flag first anyway. Under --drills the dump is restored in full into a scratch
database (<db>_conf_<run>) that the Job creates and drops; the module database is never the target.
"""

import json
import os
import re
import tempfile

from ..context import CheckError, Skip
from . import check

MODULE = "planka"
FULLNAME = f"module-{MODULE}"
STRIP_LABELS = (
    "controller-uid",
    "job-name",
    "batch.kubernetes.io/controller-uid",
    "batch.kubernetes.io/job-name",
)


def _planka_tenant(ctx):
    for t in ctx.tenants:
        mods = ctx.fleet.spokes.get(t, {}).get("modules") or []
        if any(
            m.get("name") == MODULE and m.get("enabled", True) is not False
            for m in mods
        ):
            return t
    return None


def _live_template(ctx, ns):
    for j in ctx.items("job", "-n", ns, "-l", "axle.dev/hook=backup", missing_ok=True):
        if j["metadata"]["name"] == f"{FULLNAME}-backup":
            return j["spec"]["template"], f"live Job {ns}/{FULLNAME}-backup"
    return None, None


def _value_files(ctx, spec, hv):
    """-f arguments for an Application's helm.valueFiles: `$<ref>/<path>` resolves into the --fleet checkout when the
    source with that `ref` is the fleet repository (the module ApplicationSet's `ref: fleet` layout); a missing file is
    skipped when ignoreMissingValueFiles is set, as Argo does. Raises Skip for anything it cannot resolve."""
    refs = {s.get("ref"): s for s in spec.get("sources") or [] if s.get("ref")}
    out, notes = [], []
    for vf in hv.get("valueFiles") or []:
        if not vf.startswith("$"):
            raise Skip(
                f"valueFile {vf} is relative to the chart repository, not resolvable from the fleet checkout"
            )
        ref, _, rel = vf[1:].partition("/")
        if ref not in refs:
            raise Skip(
                f"valueFile {vf} names ref {ref!r}, which no source of the Application declares"
            )
        path = os.path.normpath(os.path.join(ctx.fleet.root, rel))
        if not path.startswith(ctx.fleet.root + os.sep):
            raise Skip(f"valueFile {vf} leaves the fleet checkout")
        if os.path.isfile(path):
            out += ["-f", path]
            notes.append(rel)
        elif not hv.get("ignoreMissingValueFiles"):
            raise Skip(f"valueFile {vf} is not in the fleet checkout {ctx.fleet.root}")
    if notes:
        src = refs[next(iter(refs))]
        notes = [
            f"valueFiles {', '.join(notes)} from --fleet (the Application tracks {src.get('repoURL', '?')}@{src.get('targetRevision', '?')})"
        ]
    return out, notes


AUTH_ERROR = re.compile(
    r"FetchReference|unauthorized|denied|401|403|authentication required|no basic auth credentials",
    re.I,
)
ACR_USER = "00000000-0000-0000-0000-000000000000"


def _registry_login(ctx, host, env):
    """helm registry login to host with the provider's token (stdin, never argv). None when logged in, else why not."""
    if ctx.provider == "gcp":
        if not ctx.have("gcloud"):
            return "gcloud is not installed for an access token"
        t = ctx.runner.run(
            ["gcloud", "auth", "print-access-token"], timeout=ctx.budget(30)
        )
        user = "oauth2accesstoken"
    else:
        if not host.endswith(".azurecr.io"):
            return f"{host} is not an Azure Container Registry; log helm in to it first"
        if not ctx.have("az"):
            return "az is not installed for an ACR token"
        t = ctx.runner.run(
            [
                "az",
                "acr",
                "login",
                "--name",
                host.split(".", 1)[0],
                "--expose-token",
                "--query",
                "accessToken",
                "-o",
                "tsv",
            ],
            timeout=ctx.budget(60),
        )
        user = ACR_USER
    token = (t.out or "").strip() if t.ok else ""
    if not token:
        return f"no {ctx.provider} registry token ({t.brief(120)})"
    ctx.remember_secret(token)
    r = ctx.runner.run(
        ["helm", "registry", "login", host, "--username", user, "--password-stdin"],
        input=token,
        timeout=ctx.budget(30),
        env=env,
    )
    return None if r.ok else f"helm registry login failed: {r.brief(160)}"


def _rendered_template(ctx, ns):
    if not ctx.have("helm"):
        raise Skip(
            f"no live {FULLNAME}-backup Job in {ns} (expired after its TTL) and helm is not installed to render it"
        )
    app = ctx.kjson(
        "get", "application", "-n", ctx.argocd_ns, f"{ns}-{MODULE}", missing_ok=True
    )
    if not app:
        raise Skip(
            f"no live {FULLNAME}-backup Job and no Argo Application {ns}-{MODULE} to render it from"
        )
    spec = app.get("spec") or {}
    src = (
        spec.get("source")
        or next((s for s in spec.get("sources") or [] if s.get("chart")), None)
        or {}
    )
    repo, chart, ver = (
        src.get("repoURL", ""),
        src.get("chart", ""),
        src.get("targetRevision", ""),
    )
    hv = src.get("helm") or {}
    if not chart:
        raise Skip(f"Application {ns}-{MODULE} has no helm chart source")
    ref = (
        f"{repo.rstrip('/')}/{chart}"
        if repo.startswith("oci://")
        else f"oci://{repo.rstrip('/')}/{chart}"
        if "://" not in repo
        else chart
    )
    argv = [
        "helm",
        "template",
        hv.get("releaseName") or f"{ns}-{MODULE}",
        ref,
        "--version",
        ver,
        "--namespace",
        ns,
        "--show-only",
        "templates/hook-backup.yaml",
    ]
    if "://" in repo and not repo.startswith("oci://"):
        argv += ["--repo", repo]
    files, notes = _value_files(ctx, spec, hv)
    with tempfile.TemporaryDirectory() as d:
        # Argo's precedence, lowest first: valueFiles, values, valuesObject, parameters.
        argv += files
        if hv.get("values"):
            p = os.path.join(d, "values.yaml")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(hv["values"])
            argv += ["-f", p]
        if hv.get("valuesObject"):
            p = os.path.join(d, "values-object.json")
            with open(p, "w", encoding="utf-8") as fh:
                json.dump(hv["valuesObject"], fh)
            argv += ["-f", p]
        for prm in hv.get("parameters") or []:
            argv += [
                "--set-string" if prm.get("forceString") else "--set",
                f"{prm['name']}={prm.get('value', '')}",
            ]
        # A throwaway registry config: the operator's own helm logins are neither used nor changed.
        env = {"HELM_REGISTRY_CONFIG": os.path.join(d, "registry.json")}
        r = ctx.runner.run(argv, timeout=ctx.budget(120), env=env)
        if (
            not r.ok
            and ref.startswith("oci://")
            and AUTH_ERROR.search((r.err or "") + (r.out or ""))
        ):
            host = ref[len("oci://") :].split("/", 1)[0]
            login = _registry_login(ctx, host, env)
            if login:
                raise Skip(
                    f"no live {FULLNAME}-backup Job in {ns} (it expires 24 h after the module sync) and the chart registry "
                    f"{host} refused helm: {login}"
                )
            notes.append(
                f"helm logged in to {host} with the {ctx.provider} token for the render, then logged out"
            )
            try:
                r = ctx.runner.run(argv, timeout=ctx.budget(120), env=env)
            finally:
                ctx.runner.run(
                    ["helm", "registry", "logout", host],
                    timeout=ctx.budget(30),
                    env=env,
                )
    if not r.ok:
        if AUTH_ERROR.search((r.err or "") + (r.out or "")):
            raise Skip(
                f"no live {FULLNAME}-backup Job in {ns} (it expires 24 h after the module sync) and helm cannot pull "
                f"{ref}@{ver}: {r.brief(200)}"
            )
        raise CheckError(f"helm template of {ref}@{ver}: {r.brief()}")
    j = ctx.kubectl(
        "create", "--dry-run=client", "-o", "json", "-f", "-", input=r.out, timeout=30
    )
    if not j.ok:
        raise CheckError(f"rendered backup hook is not a valid manifest: {j.brief()}")
    return json.loads(j.out)["spec"]["template"], "; ".join(
        [f"chart {chart}@{ver} rendered with helm"] + notes
    )


def _job(ctx, ns, name, template, command, env_drop=(), env_set=None):
    tpl = json.loads(json.dumps(template))
    meta = tpl.setdefault("metadata", {})
    labels = {
        k: v for k, v in (meta.get("labels") or {}).items() if k not in STRIP_LABELS
    }
    labels["axle.dev/conformance"] = ctx.run_id
    meta["labels"] = labels
    meta.pop("annotations", None)
    c = tpl["spec"]["containers"][0]
    c["command"] = command
    c.pop("args", None)
    env = [
        e
        for e in c.get("env") or []
        if e.get("name") not in env_drop and e.get("name") not in (env_set or {})
    ]
    env += [{"name": k, "value": v} for k, v in (env_set or {}).items()]
    c["env"] = env
    tpl["spec"]["restartPolicy"] = "Never"
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {
            "name": name,
            "namespace": ns,
            "labels": {
                "axle.dev/conformance": ctx.run_id,
                "axle.dev/component": "hook",
            },
        },
        "spec": {
            "backoffLimit": 0,
            "activeDeadlineSeconds": max(60, ctx.budget(900)),
            "ttlSecondsAfterFinished": 3600,
            "template": tpl,
        },
    }


def _run_job(ctx, ns, job):
    """Create, wait, return (succeeded, last JSON line or None, log tail)."""
    name = job["metadata"]["name"]
    r = ctx.kubectl("create", "-f", "-", input=json.dumps(job), timeout=60)
    if not r.ok:
        raise CheckError(f"Job {ns}/{name} not created: {r.brief()}")
    ctx.cleanups.append(
        lambda: ctx.runner.run(
            [
                "kubectl",
                "delete",
                "job",
                "-n",
                ns,
                name,
                "--wait=false",
                "--cascade=background",
                "--ignore-not-found",
            ],
            timeout=60,
        )
    )
    done = None
    while ctx.remaining() > 5:
        st = (ctx.kjson("get", "job", "-n", ns, name) or {}).get("status") or {}
        if st.get("succeeded"):
            done = True
            break
        if st.get("failed") or any(
            c.get("type") == "Failed" and c.get("status") == "True"
            for c in st.get("conditions") or []
        ):
            done = False
            break
        ctx.sleep(5)
    logs = ctx.kubectl("logs", "-n", ns, f"job/{name}", "--tail=200", timeout=30)
    lines = (logs.out or "").strip().splitlines()
    result = None
    for ln in reversed(lines):
        if ln.startswith("{"):
            try:
                result = json.loads(ln)
                break
            except ValueError:
                pass  # a log line that only looks like JSON: keep looking for the last JSON record
    tail = " | ".join(ctx.redact(ln) for ln in lines[-4:] if not ln.startswith("{"))
    if done is None:
        raise CheckError(
            f"Job {ns}/{name} did not finish within the time box; log: {tail[:300]}"
        )
    return done, result, tail


@check(
    "backup-restore",
    "The planka backup hook run as a Job writes an object and its sha256 sidecar; restore.sh --verify-only "
    "downloads it, checks the sidecar and lists the dump; with --drills the dump is restored into a scratch database",
    requires=("kubectl", "tenant"),
)
def backup_restore(ctx, rec):
    slug = _planka_tenant(ctx)
    if not slug:
        raise Skip(
            f"no selected tenant has the {MODULE} module enabled (spokes/<slug>/modules.yaml)"
        )
    ns = ctx.fleet.namespace(slug)
    cm = ctx.kjson("get", "configmap", "-n", ns, f"{FULLNAME}-hooks", missing_ok=True)
    if not cm:
        raise CheckError(
            f"ConfigMap {ns}/{FULLNAME}-hooks not found (module not installed?)"
        )
    scripts = cm.get("data") or {}
    tpl, origin = _live_template(ctx, ns)
    if not tpl:
        tpl, origin = _rendered_template(ctx, ns)
    chart_version = (tpl.get("metadata") or {}).get("labels", {}).get(
        "app.kubernetes.io/version"
    ) or ""
    rec.note(f"tenant {slug}: hook pod template from {origin}")
    rid = ctx.run_id[-6:]

    ok, out, tail = _run_job(
        ctx,
        ns,
        _job(
            ctx,
            ns,
            f"conformance-backup-{rid}",
            tpl,
            ["/bin/bash", "/scripts/backup.sh"],
        ),
    )
    if not ok or not out or not out.get("object"):
        rec.bad(f"backup Job failed: {tail[:300]}")
        return
    rec.ok(
        f"backup {out['object']} ({out.get('bytes')} bytes, {out.get('tables')} tables, sha256 {str(out.get('sha256'))[:12]}…)"
    )
    # A module chart released before the conformance hook changes: the deployed scripts lack restore.sh --verify-only
    # and the backup .sha256 sidecar. The restore cannot be verified on it, which is a property of the release, not a
    # defect of the install: SKIP like the A2/A3 images, keep the backup line, never run the old restore.sh.
    missing = [
        what
        for what, ok in (
            (
                "restore.sh --verify-only",
                "--verify-only" in scripts.get("restore.sh", ""),
            ),
            (
                "the backup.sh .sha256 sidecar",
                ".sha256" in scripts.get("backup.sh", ""),
            ),
        )
        if not ok
    ]
    if missing:
        version = out.get("moduleVersion") or chart_version or "?"
        rec.skip(
            f"module chart predates the conformance release ({FULLNAME}@{version}): the deployed hooks lack {' and '.join(missing)}; "
            "the restore is not verified"
        )
        return

    db_env = (
        "PGHOST",
        "PGPORT",
        "PGDATABASE",
        "PGUSER",
        "PGPASSWORD",
        "PGSSLMODE",
        "PGSSLROOTCERT",
        "DATABASE_URL",
    )
    ok, ver, tail = _run_job(
        ctx,
        ns,
        _job(
            ctx,
            ns,
            f"conformance-verify-{rid}",
            tpl,
            ["/bin/bash", "/scripts/restore.sh", "--verify-only"],
            env_drop=db_env,
            env_set={"RESTORE_OBJECT": out["object"], "RESTORE_REQUIRE_SHA256": "true"},
        ),
    )
    if not ok or not ver or not ver.get("verified"):
        rec.bad(f"restore.sh --verify-only failed: {tail[:300]}")
        return
    if ver.get("sha256") != out.get("sha256"):
        rec.bad(
            f"verify-only read sha256 {str(ver.get('sha256'))[:12]}…, the backup wrote {str(out.get('sha256'))[:12]}…"
        )
    else:
        rec.ok(
            f"restore.sh --verify-only: downloaded, sha256 sidecar matches, {ver.get('format')} dump lists {ver.get('entries')} entries"
        )

    if not ctx.drills:
        rec.note("the full restore into a scratch database is a --drills step; not run")
        rec.summary = f"backup + verify-only restore of {MODULE} on {slug}"
        return
    script = (
        'set -uo pipefail; orig="$PGDATABASE"; scratch="${orig}_conf_'
        + rid
        + '"; [ "$scratch" != "$orig" ] || exit 3; '
        'psql -v ON_ERROR_STOP=1 -q -d "$orig" -c "CREATE DATABASE \\"$scratch\\"" || { echo "{\\"restored\\":false,\\"error\\":\\"CREATE DATABASE refused for the module role\\"}"; exit 1; }; '
        'rc=0; PGDATABASE="$scratch" bash /scripts/restore.sh || rc=$?; '
        't=$(PGDATABASE="$scratch" psql -tAqc "select count(*) from information_schema.tables where table_schema=\'public\'" 2>/dev/null || echo -1); '
        'psql -q -d "$orig" -c "DROP DATABASE \\"$scratch\\"" || echo "WARN: scratch database $scratch not dropped"; '
        'printf \'{"restored":%s,"scratchDatabase":"%s","tables":%s}\\n\' "$([ $rc = 0 ] && echo true || echo false)" "$scratch" "${t:--1}"; exit $rc'
    )
    ok, full, tail = _run_job(
        ctx,
        ns,
        _job(
            ctx,
            ns,
            f"conformance-restore-{rid}",
            tpl,
            ["/bin/bash", "-c", script],
            env_set={"RESTORE_OBJECT": out["object"], "RESTORE_REQUIRE_SHA256": "true"},
        ),
    )
    if ok and full and full.get("restored"):
        same = str(full.get("tables")) == str(out.get("tables"))
        (rec.ok if same else rec.bad)(
            f"--drills: restored into {full.get('scratchDatabase')} ({full.get('tables')} tables, backup had {out.get('tables')}); scratch database dropped"
        )
    else:
        rec.bad(
            f"--drills: full restore failed: {(full or {}).get('error') or tail[:300]}"
        )
    rec.summary = (
        rec.summary or f"backup, verify-only and scratch restore of {MODULE} on {slug}"
    )

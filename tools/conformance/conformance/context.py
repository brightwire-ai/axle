"""Shared state of one run: the fleet, the provider, the external tools, the Control API, secrets, port-forwards
and the scratch namespace. Checks receive one Context and raise Skip or CheckError, or record evidence.

Safety (PRD F16, plan unit 25): the only cluster writes are the scratch namespace this run creates (and deletes in
close()), the planka backup Job and its verify-only restore Job (backup-restore), TokenRequests (secrets-isolation),
and the --drills steps. Secrets are read into memory only: never logged, never in argv, never in the report.
"""

import hashlib
import json
import os
import re
import socket
import threading
import time

from .runner import redact


class Skip(Exception):
    """The check cannot run here; the message is the reason in the report."""


class CheckError(Exception):
    """The check ran and failed; the message is the last evidence line."""


OPERATOR_TOKEN_SKIP = "needs an operator token: run the spoke-acceptance skill from a hub-admin session or pass AXLE_OPERATOR_TOKEN"
AZURE_PREFIX_RE = re.compile(r"^[a-z][a-z0-9]{2,5}$")


def kv_locate(logical, prefix):
    """Logical secret name -> (vault, Key Vault secret name), as services/control-api/src/cloud/names.js and
    tools/migrate/lib/common.sh kv_locate map it (plan unit A1)."""
    if not AZURE_PREFIX_RE.match(prefix or ""):
        raise Skip(
            "the Azure name prefix is unknown (--azure-prefix, AXLE_AZURE_PREFIX, or the platform ClusterSecretStore vaultUrl)"
        )
    m = re.fullmatch(
        r"tenant--([a-z][a-z0-9-]{1,30}[a-z0-9])--([A-Z][A-Z0-9_]{1,63})", logical
    )
    if m:
        return (
            f"kv-{prefix}-t-{hashlib.sha1(m[1].encode()).hexdigest()[:8]}",
            f"tenant--{m[2].replace('_', '-')}",
        )
    m = re.fullmatch(
        r"platform--([a-z][a-z0-9-]{1,40})--([A-Z][A-Z0-9_]{1,63})", logical
    )
    if m:
        return f"kv-{prefix}-platform", f"platform--{m[1]}--{m[2].replace('_', '-')}"
    raise ValueError(f"kv_locate: {logical} is not a tenant-- or platform-- name")


def tenant_vault(prefix, slug):
    return f"kv-{prefix}-t-{hashlib.sha1(slug.encode()).hexdigest()[:8]}"


def long_running_containers(pod):
    """Containers that stay up for the life of the pod.

    spec.containers, plus init containers with restartPolicy Always (native
    sidecars). An init container without that policy runs to completion and is
    not an exec target.
    """
    spec = (pod or {}).get("spec") or {}
    found = list(spec.get("containers") or [])
    found.extend(
        c
        for c in spec.get("initContainers") or []
        if c.get("restartPolicy") == "Always"
    )
    return found


def long_running_statuses(pod):
    """Status of the containers long_running_containers names.

    App-container status is status.containerStatuses. A native sidecar is
    reported under status.initContainerStatuses, and that entry is included
    whether or not ready is true, the same way an app container that is not
    ready stays in containerStatuses. A plain init container is left out even
    when its status.ready is true after it exits.
    """
    status = (pod or {}).get("status") or {}
    native = {
        c.get("name")
        for c in ((pod or {}).get("spec") or {}).get("initContainers") or []
        if c.get("restartPolicy") == "Always"
    }
    out = list(status.get("containerStatuses") or [])
    seen = {st.get("name") for st in out}
    for st in status.get("initContainerStatuses") or []:
        name = st.get("name")
        if name in native and name not in seen:
            out.append(st)
            seen.add(name)
    return out


class Context:
    def __init__(
        self,
        *,
        provider,
        fleet,
        runner,
        net,
        run_id,
        report_dir,
        tenants,
        profile="install",
        drills=False,
        login=False,
        timeout=300,
        hub_url="",
        hub_token_from="",
        azure_prefix="",
        gcp_project="",
        platform_ns="platform",
        argocd_ns="argocd",
        env=None,
        log=None,
        clock=time.monotonic,
    ):
        self.provider = provider
        self.fleet = fleet
        self.runner = runner
        self.net = net
        self.run_id = run_id
        self.report_dir = report_dir
        self.tenants = list(tenants)
        self.profile = profile
        self.drills = drills
        self.login = login
        self.timeout = timeout
        self.hub_url = hub_url.rstrip("/")
        self.env = dict(os.environ if env is None else env)
        self.hub_token_from = hub_token_from or (
            "env"
            if self.env.get("AXLE_HUB_TOKEN")
            else "kv"
            if provider == "azure"
            else "sm"
        )
        self._azure_prefix = azure_prefix or self.env.get("AXLE_AZURE_PREFIX", "")
        self._gcp_project = gcp_project or self.env.get("AXLE_PROJECT", "")
        self.platform_ns = platform_ns
        self.argocd_ns = argocd_ns
        self.log = log or (lambda line: None)
        self.clock = clock
        self._local = threading.local()
        self._secrets = {}
        self._known_secret_values = []
        self._pf = {}
        self._procs = []
        self._scratch = None
        self._lock = threading.Lock()
        self.cleanups = []

    # ---- time box ---------------------------------------------------------------------------------------------
    def start_check(self, seconds):
        self._local.deadline = self.clock() + seconds

    def remaining(self):
        d = getattr(self._local, "deadline", None)
        return max(1.0, d - self.clock()) if d else float(self.timeout)

    def budget(self, cap):
        return max(1, int(min(cap, self.remaining())))

    def sleep(self, seconds):
        self.net.sleep(min(seconds, max(0.0, self.remaining() - 1)))

    # ---- tools ------------------------------------------------------------------------------------------------
    def have(self, binary):
        return bool(self.runner.which(binary))

    def kubectl(self, *args, input=None, timeout=60):
        return self.runner.run(
            ["kubectl", *args], input=input, timeout=self.budget(timeout)
        )

    def kjson(self, *args, timeout=60, missing_ok=False):
        r = self.kubectl(*args, "-o", "json", timeout=timeout)
        if not r.ok:
            if (
                missing_ok
                and "NotFound" in (r.err or "")
                or missing_ok
                and "the server doesn't have a resource type" in (r.err or "")
            ):
                return None
            raise CheckError(f"kubectl {' '.join(args)}: {r.brief()}")
        try:
            return json.loads(r.out or "null")
        except ValueError as e:
            raise CheckError(f"kubectl {' '.join(args)}: unreadable JSON ({e})") from e

    def items(self, *args, timeout=60, missing_ok=False):
        d = self.kjson("get", *args, timeout=timeout, missing_ok=missing_ok)
        return (d or {}).get("items") or []

    def find_pod(self, ns, selector, container=None):
        """A Running pod for the selector (with that container, when given), or None.

        The container may be a regular container or a native sidecar. A plain
        init container does not match.
        """
        for p in self.items(
            "pod",
            "-n",
            ns,
            "-l",
            selector,
            "--field-selector=status.phase=Running",
            missing_ok=True,
        ):
            names = [c.get("name") for c in long_running_containers(p)]
            if container is None or container in names:
                return p["metadata"]["name"]
        return None

    def pod_exec(self, ns, pod, container, argv, input=None, timeout=90):
        """kubectl exec -c. A native sidecar is addressed by name."""
        return self.kubectl(
            "exec",
            "-i",
            "-n",
            ns,
            pod,
            "-c",
            container,
            "--",
            *argv,
            input=input,
            timeout=timeout,
        )

    def pod_node(self, ns, pod, container, script, timeout=90):
        """Run an ES module in the container's own node (stdin, never argv) and return its last JSON line."""
        r = self.pod_exec(
            ns,
            pod,
            container,
            ["node", "--input-type=module", "-"],
            input=script,
            timeout=timeout,
        )
        for line in reversed((r.out or "").strip().splitlines()):
            line = line.strip()
            if line.startswith("{"):
                try:
                    return json.loads(line)
                except ValueError:
                    break
        raise CheckError(
            f"node probe in {ns}/{pod}:{container} gave no result (rc {r.rc}): {r.brief(200)}"
        )

    def pod_has(self, ns, pod, container, *binaries):
        script = " && ".join(f"command -v {b} >/dev/null" for b in binaries)
        return self.pod_exec(ns, pod, container, ["sh", "-c", script], timeout=30).ok

    # ---- secrets ----------------------------------------------------------------------------------------------
    def azure_prefix(self):
        if self._azure_prefix:
            return self._azure_prefix
        store = (
            self.kjson(
                "get", "clustersecretstore", self.fleet.platform_store, missing_ok=True
            )
            or {}
        )
        url = (
            ((store.get("spec") or {}).get("provider") or {}).get("azurekv") or {}
        ).get("vaultUrl", "")
        m = re.match(r"https://kv-([a-z][a-z0-9]{2,5})-platform\.", url)
        self._azure_prefix = m[1] if m else ""
        return self._azure_prefix

    def gcp_project(self):
        if self._gcp_project:
            return self._gcp_project
        r = self.runner.run(
            ["gcloud", "config", "get-value", "project"], timeout=self.budget(30)
        )
        self._gcp_project = (r.out or "").strip() if r.ok else ""
        return self._gcp_project

    def secret(self, logical, source=None):
        """A secret value by logical name from Key Vault (az), Secret Manager (gcloud) or the environment. In memory
        only; every value read is added to the redaction list. None when it cannot be read."""
        source = source or ("kv" if self.provider == "azure" else "sm")
        key = (source, logical)
        if key in self._secrets:
            return self._secrets[key]
        val = None
        if source == "kv":
            if not self.have("az"):
                raise Skip("az is not installed (Key Vault read)")
            vault, name = kv_locate(logical, self.azure_prefix())
            r = self.runner.run(
                [
                    "az",
                    "keyvault",
                    "secret",
                    "show",
                    "--vault-name",
                    vault,
                    "--name",
                    name,
                    "--query",
                    "value",
                    "-o",
                    "tsv",
                ],
                timeout=self.budget(45),
            )
            val = r.out.strip() if r.ok and r.out.strip() else None
        elif source == "sm":
            if not self.have("gcloud"):
                raise Skip("gcloud is not installed (Secret Manager read)")
            argv = [
                "gcloud",
                "secrets",
                "versions",
                "access",
                "latest",
                "--secret",
                logical,
            ]
            if self.gcp_project():
                argv += ["--project", self.gcp_project()]
            r = self.runner.run(argv, timeout=self.budget(45))
            val = r.out.strip() if r.ok and r.out.strip() else None
        elif source == "env":
            val = self.env.get(logical) or None
        if val:
            self._known_secret_values.append(val)
        self._secrets[key] = val
        return val

    def hub_token(self):
        if self.hub_token_from == "env":
            tok = self.secret("AXLE_HUB_TOKEN", "env")
            if not tok:
                raise Skip("AXLE_HUB_TOKEN is not set (--hub-token-from env)")
            return tok
        tok = self.secret("platform--control-api--HUB_TOKEN", self.hub_token_from)
        if not tok:
            store = "Key Vault" if self.hub_token_from == "kv" else "Secret Manager"
            raise Skip(
                f"platform--control-api--HUB_TOKEN could not be read from {store}"
            )
        return tok

    def operator_token(self):
        """A hub-admin person's access token (mcp-axle client). POST /api/conversations and hub_chat_* accept only a
        human principal (ADR-010), never the hub token, so the install workflow cannot run hub-conversation: a person
        runs it afterwards. In GitHub Actions the variable is ignored, so a person's token is never wired from a
        repository secret."""
        if self.env.get("GITHUB_ACTIONS") == "true":
            raise Skip(
                f"{OPERATOR_TOKEN_SKIP} (AXLE_OPERATOR_TOKEN is ignored in GitHub Actions: a person's token never "
                "comes from a repository secret)"
            )
        tok = self.secret("AXLE_OPERATOR_TOKEN", "env")
        if not tok:
            raise Skip(OPERATOR_TOKEN_SKIP)
        return tok

    def remember_secret(self, value):
        """A credential obtained outside secret() (a registry token): redacted from every log and report line."""
        if value:
            self._known_secret_values.append(value)

    def redact(self, text):
        return redact(text, self._known_secret_values)

    # ---- network ----------------------------------------------------------------------------------------------
    def port_forward(self, ns, svc, port):
        """http://127.0.0.1:<local> forwarded to svc/<svc>:<port>; reused for the run, stopped in close()."""
        key = (ns, svc, port)
        with self._lock:
            if key in self._pf:
                return self._pf[key]
            if not self.have("kubectl"):
                raise Skip("kubectl is not installed (port-forward)")
            with socket.socket() as s:
                s.bind(("127.0.0.1", 0))
                local = s.getsockname()[1]
            proc = self.runner.spawn(
                ["kubectl", "-n", ns, "port-forward", f"svc/{svc}", f"{local}:{port}"]
            )
            self._procs.append(proc)
            for _ in range(60):
                if proc.poll() is not None:
                    raise CheckError(f"port-forward to {ns}/svc/{svc}:{port} exited")
                if self.net.port_open("127.0.0.1", local):
                    self._pf[key] = f"http://127.0.0.1:{local}"
                    return self._pf[key]
                self.net.sleep(0.25)
            raise CheckError(f"port-forward to {ns}/svc/{svc}:{port} did not answer")

    def hub_base(self):
        if self.hub_url:
            return self.hub_url
        return self.port_forward(self.platform_ns, "control-api", 8080)

    def api(self, method, path, body=None, token="hub", timeout=60, query=None):
        """Control API call with the hub token (or token='operator', or a literal token)."""
        tok = (
            self.hub_token()
            if token == "hub"
            else self.operator_token()
            if token == "operator"
            else token
        )
        url = self.hub_base() + path
        if query:
            from urllib.parse import urlencode

            url += "?" + urlencode(query)
        res = self.net.request(
            method,
            url,
            headers={"authorization": f"Bearer {tok}", "accept": "application/json"},
            body=body,
            timeout=self.budget(timeout),
        )
        self.log(
            f"{method} {path} -> {res.status if res.status is not None else res.error}"
        )
        return res

    def api_json(
        self,
        method,
        path,
        body=None,
        token="hub",
        timeout=60,
        query=None,
        ok=(200, 201),
    ):
        res = self.api(
            method, path, body=body, token=token, timeout=timeout, query=query
        )
        if res.status not in ok:
            raise CheckError(
                f"{method} {path}: HTTP {res.status if res.status is not None else res.error} {self.redact(res.text()[:200])}"
            )
        data = res.json()
        if data is None:
            raise CheckError(f"{method} {path}: not JSON")
        return data

    # ---- scratch namespace ------------------------------------------------------------------------------------
    def scratch_namespace(self):
        """A short-lived tenant-labelled namespace so the tenant admission bindings apply to it. Created once per
        run, deleted in close(). Its slug is conformance-<run id>, never a real tenant."""
        with self._lock:
            if self._scratch:
                return self._scratch
            slug = f"conformance-{self.run_id[-6:]}"
            name = self.fleet.namespace(slug)
            mb_key, mb_val = self.fleet.managed_by
            profile = (
                "lite" if "lite" in self.fleet.profiles else self.fleet.profiles[0]
            )
            ns = {
                "apiVersion": "v1",
                "kind": "Namespace",
                "metadata": {
                    "name": name,
                    "labels": {
                        self.fleet.tenant_label: slug,
                        self.fleet.profile_label: profile,
                        mb_key: mb_val,
                        "axle.dev/conformance": self.run_id,
                    },
                },
            }
            r = self.kubectl("create", "-f", "-", input=json.dumps(ns), timeout=60)
            if not r.ok:
                raise CheckError(
                    f"scratch namespace {name} could not be created: {r.brief()}"
                )
            self._scratch = name
            return name

    def close(self):
        if self._scratch:
            r = self.runner.run(
                [
                    "kubectl",
                    "delete",
                    "namespace",
                    self._scratch,
                    "--wait=false",
                    "--ignore-not-found",
                ],
                timeout=60,
            )
            self.log(
                f"scratch namespace {self._scratch} deleted"
                if r.ok
                else f"WARN: scratch namespace {self._scratch} not deleted: {r.brief()}"
            )
        for fn in reversed(self.cleanups):
            try:
                fn()
            except Exception as e:  # noqa: BLE001 - cleanup must not stop the report
                self.log(f"WARN: cleanup failed: {e}")
        for p in self._procs:
            try:
                p.terminate()
            except OSError:
                pass  # best effort: the port-forward may already have exited

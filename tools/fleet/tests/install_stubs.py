#!/usr/bin/env python3
"""Stub az, kubectl, helm, kubelogin, argocd, curl and gh for the install step tests (plan unit A16).

Each stub is this file run as a script under the tool's name. State lives in $STUB_DIR: kv/<vault>/<name> (Key
Vault), k8s.json (ConfigMaps, Secrets, applied objects, rollouts), calls.log (one line per call: the tool and its
arguments, never a file's content). Behaviour switches come from the environment (STUB_*), set by the tests.
"""

import base64
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path

D = Path(os.environ.get("STUB_DIR", "."))


def log(line):
    with open(D / "calls.log", "a") as f:
        f.write(line + "\n")


def opt(args, name, default=None):
    return args[args.index(name) + 1] if name in args else default


def state():
    p = D / "k8s.json"
    return (
        json.loads(p.read_text())
        if p.exists()
        else {"configmaps": {}, "secrets": {}, "applied": [], "restarts": []}
    )


def save(s):
    # A background port-forward can be killed by the install script at any time.
    # Never leave the shared state truncated if a stub exits during persistence.
    name = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", dir=D, prefix=".k8s-", delete=False
        ) as f:
            name = f.name
            json.dump(s, f, indent=1, sort_keys=True)
        os.replace(name, D / "k8s.json")
    finally:
        if name:
            Path(name).unlink(missing_ok=True)


def az(a):
    log("az " + " ".join(a))
    if a[:3] == ["keyvault", "secret", "show"]:
        f = D / "kv" / opt(a, "--vault-name") / opt(a, "--name")
        if not f.exists():
            sys.exit(3)
        if opt(a, "--query") == "value":
            v = f.read_text()
            print(
                json.dumps(v) if opt(a, "-o") == "json" else v
            )  # tsv adds a newline, like az
        else:
            print(f"https://x/secrets/{opt(a, '--name')}/1")
    elif a[:3] == ["keyvault", "secret", "set"]:
        f = D / "kv" / opt(a, "--vault-name") / opt(a, "--name")
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(Path(opt(a, "--file")).read_text())
    elif a[:2] == ["keyvault", "show"]:
        f = D / "fw" / opt(a, "--name")
        print(f.read_text() if f.exists() else "", end="")
    elif a[:3] == ["keyvault", "network-rule", "add"] or a[:3] == [
        "keyvault",
        "network-rule",
        "remove",
    ]:
        f = D / "fw" / opt(a, "--name")
        f.parent.mkdir(parents=True, exist_ok=True)
        rules = [
            r
            for r in (f.read_text().split() if f.exists() else [])
            if r != opt(a, "--ip-address")
        ]
        if a[2] == "add":
            rules.append(opt(a, "--ip-address"))
        f.write_text("".join(r + "\n" for r in rules))
    elif a[:3] == ["keyvault", "secret", "list"]:
        if os.environ.get("STUB_KV_FORBIDDEN"):
            sys.exit(
                "(Forbidden) Client address is not authorized and caller is not a trusted service."
            )
    elif a[:2] == ["aks", "show"]:
        f = D / "aks-ranges"
        print(f.read_text() if f.exists() else os.environ.get("STUB_AKS_RANGES", ""))
    elif a[:2] == ["aks", "update"]:
        (D / "aks-ranges").write_text(
            opt(a, "--api-server-authorized-ip-ranges").replace(",", "\t")
        )
    elif a[:2] == ["acr", "show"]:
        f = D / "fw" / opt(a, "--name")
        if opt(a, "--query") == "networkRuleSet.defaultAction":
            print(os.environ.get("STUB_ACR_DEFAULT", ""))
        else:
            print(f.read_text() if f.exists() else "", end="")
    elif a[:3] == ["acr", "network-rule", "add"] or a[:3] == [
        "acr",
        "network-rule",
        "remove",
    ]:
        f = D / "fw" / opt(a, "--name")
        f.parent.mkdir(parents=True, exist_ok=True)
        rules = [
            r
            for r in (f.read_text().split() if f.exists() else [])
            if r != opt(a, "--ip-address")
        ]
        if a[2] == "add":
            rules.append(opt(a, "--ip-address"))
        f.write_text("".join(r + "\n" for r in rules))
    elif a[:3] == ["acr", "repository", "list"]:
        if os.environ.get("STUB_ACR_FORBIDDEN"):
            sys.exit("denied: client with IP is not allowed access")
    elif a[:2] == ["acr", "login"]:
        # STUB_ACR_LOGIN_FAIL=<n>: the first n logins are refused (a firewall rule still propagating).
        f = D / "acr-login-fail"
        if not f.exists():
            f.write_text(os.environ.get("STUB_ACR_LOGIN_FAIL", "0"))
        n = int(f.read_text())
        if n > 0:
            f.write_text(str(n - 1))
            sys.exit(
                "DOCKER_COMMAND_ERROR: denied: client with IP '198.51.100.7' is not allowed access"
            )
        if "--expose-token" in a:
            print("acr-access-token-value")
    elif a[:2] == ["aks", "get-credentials"]:
        Path(opt(a, "--file")).write_text("apiVersion: v1\nkind: Config\n")
    else:
        log("az (unhandled)")


def kubectl(a):
    log("kubectl " + " ".join(a))
    s = state()
    initial = json.dumps(s, sort_keys=True)
    ns = opt(a, "-n", "default")
    rest = [
        x for i, x in enumerate(a) if not (x == "-n" or (i > 0 and a[i - 1] == "-n"))
    ]
    verb = rest[0]
    if verb == "auth":
        print(os.environ.get("STUB_CAN_I", "yes"))
    elif verb == "config":
        pass
    elif verb == "get" and rest[1] == "configmap":
        key = f"{ns}/{rest[2]}"
        if key not in s["configmaps"]:
            sys.exit(1)
        jp = opt(a, "-o", "")
        if jp == "json":
            print(
                json.dumps(
                    {
                        "apiVersion": "v1",
                        "kind": "ConfigMap",
                        "metadata": {
                            "name": rest[2],
                            "namespace": ns,
                            "resourceVersion": str(
                                s.get("configmap_rvs", {}).get(key, "1")
                            ),
                        },
                        "data": s["configmaps"][key],
                    }
                )
            )
        elif jp.startswith("jsonpath={.data."):
            k = jp[len("jsonpath={.data.") : -1].replace("\\.", ".")
            v = s["configmaps"][key].get(k)
            if v is None:
                sys.exit(0)
            sys.stdout.write(v)
    elif verb == "create" and rest[1] == "configmap":
        key = f"{ns}/{rest[2]}"
        if key in s["configmaps"]:
            print(
                f'Error from server (AlreadyExists): configmaps "{rest[2]}" already exists',
                file=sys.stderr,
            )
            sys.exit(1)
        data = {}
        for x in a:
            if x.startswith("--from-literal="):
                k, v = x[len("--from-literal=") :].split("=", 1)
                data[k] = v
        s["configmaps"][key] = data
        s.setdefault("configmap_rvs", {})[key] = "1"
        if opt(a, "-o", "") == "json":
            print(
                json.dumps(
                    {
                        "apiVersion": "v1",
                        "kind": "ConfigMap",
                        "metadata": {
                            "name": rest[2],
                            "namespace": ns,
                            "resourceVersion": "1",
                        },
                        "data": data,
                    }
                )
            )
    elif verb == "delete" and rest[1] == "configmap":
        key = f"{ns}/{rest[2]}"
        existed = s["configmaps"].pop(key, None) is not None
        s.get("configmap_rvs", {}).pop(key, None)
        if not existed and "--ignore-not-found" not in a:
            print(
                f'Error from server (NotFound): configmaps "{rest[2]}" not found',
                file=sys.stderr,
            )
            sys.exit(1)
    elif verb == "patch" and rest[1] == "configmap":
        key = f"{ns}/{rest[2]}"
        s["configmaps"][key].update(json.loads(opt(a, "-p"))["data"])
        cur_rv = int(str(s.get("configmap_rvs", {}).get(key, "1")))
        s.setdefault("configmap_rvs", {})[key] = str(cur_rv + 1)
    elif verb == "replace":
        doc = json.loads(Path(opt(a, "-f")).read_text())
        if doc.get("kind") == "ConfigMap":
            meta = doc.get("metadata") or {}
            cm_ns = meta.get("namespace", ns)
            cm_name = meta["name"]
            key = f"{cm_ns}/{cm_name}"
            if key not in s["configmaps"]:
                print(
                    f'Error from server (NotFound): configmaps "{cm_name}" not found',
                    file=sys.stderr,
                )
                sys.exit(1)
            cur_rv = str(s.get("configmap_rvs", {}).get(key, "1"))
            want_rv = str(meta.get("resourceVersion") or "")
            if not want_rv or want_rv != cur_rv:
                print(
                    f'Error from server (Conflict): Operation cannot be fulfilled on configmaps "{cm_name}": the object has been modified',
                    file=sys.stderr,
                )
                sys.exit(1)
            new_rv = str(int(cur_rv) + 1)
            s["configmaps"][key] = doc.get("data") or {}
            s.setdefault("configmap_rvs", {})[key] = new_rv
            if opt(a, "-o", "") == "json":
                print(
                    json.dumps(
                        {
                            "apiVersion": "v1",
                            "kind": "ConfigMap",
                            "metadata": {
                                "name": cm_name,
                                "namespace": cm_ns,
                                "resourceVersion": new_rv,
                            },
                            "data": s["configmaps"][key],
                        }
                    )
                )
    elif verb == "get" and rest[1] == "secret":
        key = f"{ns}/{rest[2]}"
        if key not in s["secrets"]:
            sys.exit(1)
        jp = opt(a, "-o", "")
        if jp.startswith("jsonpath={.data."):
            k = jp[len("jsonpath={.data.") : -1].replace("\\.", ".")
            sys.stdout.write(s["secrets"][key].get(k, ""))
    elif verb == "patch" and rest[1] == "secret":
        body = json.loads(Path(opt(a, "--patch-file")).read_text())
        s["secrets"].setdefault(f"{ns}/{rest[2]}", {}).update(body["data"])
    elif verb == "create" and rest[1] == "secret":
        data = {}
        for _i, x in enumerate(a):
            if x.startswith("--from-literal="):
                k, v = x[len("--from-literal=") :].split("=", 1)
                data[k] = base64.b64encode(v.encode()).decode()
            elif x.startswith("--from-file="):
                k, f = x[len("--from-file=") :].split("=", 1)
                data[k] = base64.b64encode(Path(f).read_bytes()).decode()
        doc = {
            "apiVersion": "v1",
            "kind": "Secret",
            "metadata": {"name": rest[3], "namespace": ns},
            "data": data,
        }
        print(json.dumps(doc))
    elif verb == "label":
        doc = json.loads(Path(opt(a, "-f")).read_text())
        for x in rest[1:]:
            if "=" in x and not x.startswith("-"):
                k, v = x.split("=", 1)
                doc["metadata"].setdefault("labels", {})[k] = v
        print(json.dumps(doc))
    elif verb == "apply":
        text = Path(opt(a, "-f")).read_text()
        try:
            doc = json.loads(text)
            name = f"{doc['kind']}/{doc['metadata'].get('namespace', ns)}/{doc['metadata']['name']}"
            if doc["kind"] == "Secret":
                s["secrets"][
                    f"{doc['metadata'].get('namespace', ns)}/{doc['metadata']['name']}"
                ] = doc["data"]
                s.setdefault("applied_secrets", {})[
                    f"{doc['metadata'].get('namespace', ns)}/{doc['metadata']['name']}"
                ] = doc["data"]
        except json.JSONDecodeError:
            kinds = re.findall(r"^kind: (\S+)", text, re.M)
            names = re.findall(r"^  name: (\S+)", text, re.M)
            name = ",".join(f"{k}/{n}" for k, n in zip(kinds, names, strict=False))
        s["applied"].append(name)
    elif verb == "delete":
        if rest[1] == "secret":
            s["secrets"].pop(f"{ns}/{rest[2]}", None)
            s.setdefault("deleted", []).append(f"Secret/{ns}/{rest[2]}")
    elif verb == "annotate":
        pass
    elif verb == "wait":
        if os.environ.get("STUB_WAIT_FAIL") and os.environ[
            "STUB_WAIT_FAIL"
        ] in " ".join(a):
            sys.exit(1)
    elif verb == "get" and rest[1].startswith("deploy/"):
        # STUB_DEPLOY_MISSING=<n>: the Deployment appears only after n lookups (Argo has not created it yet).
        f = D / "deploy-missing"
        if not f.exists():
            f.write_text(os.environ.get("STUB_DEPLOY_MISSING", "0"))
        n = int(f.read_text())
        if n > 0:
            f.write_text(str(n - 1))
            sys.exit(
                f'Error from server (NotFound): deployments.apps "{rest[1].split("/", 1)[1]}" not found'
            )
        print(f"deployment.apps/{rest[1].split('/', 1)[1]}")
    elif verb == "rollout":
        if rest[1] == "restart":
            target = (
                rest[3]
                if rest[2] in ("deployment", "deploy")
                else rest[2].split("/")[-1]
            )
            s["restarts"].append(f"{ns}/{target}")
    elif verb == "logs":
        print(os.environ.get("STUB_LOGS", "ok"))
    elif verb == "exec":
        sys.stdout.write("#!/usr/bin/env bash\nexit 0\n")
    elif verb == "port-forward":
        pass
    elif verb == "patch" and rest[1].startswith("applications") and "/" in rest[1]:
        (D / f"op-{rest[1].split('/', 1)[1]}").write_text(
            os.environ.get("STUB_OP_AFTER_SYNC", "Succeeded")
        )
    elif verb == "get" and rest[1].startswith("applications"):
        names = os.environ.get(
            "STUB_APPS", "root axle-platform hub spoke-example-tenant"
        ).split()
        if "/" in rest[1]:  # one Application: exists unless STUB_MISSING_APPS names it
            name = rest[1].split("/", 1)[1]
            if name in os.environ.get("STUB_MISSING_APPS", "").split():
                sys.exit(1)
            if "-o" in rest and "operationState.phase" in opt(rest, "-o", ""):
                f = D / f"op-{name}"
                print(
                    f.read_text()
                    if f.exists()
                    else os.environ.get("STUB_OP_PHASE", "Succeeded"),
                    end="",
                )
            elif "-o" in rest and "jsonpath" in opt(rest, "-o", ""):
                print(os.environ.get("STUB_ROOT_CONDITION", ""))
            return
        if (
            "-o" in rest and opt(rest, "-o", "") == "json"
        ):  # the list stale-ops.py reads
            print(
                os.environ.get("STUB_APPS_JSON")
                or json.dumps(
                    {
                        "items": [
                            {
                                "metadata": {"name": n},
                                "status": {
                                    "sync": {"status": "Synced"},
                                    "operationState": {"phase": "Succeeded"},
                                },
                            }
                            for n in names
                        ]
                    }
                )
            )
            return
        for n in names:
            print(f"application.argoproj.io/{n}")
    else:
        log("kubectl (unhandled)")
    if json.dumps(s, sort_keys=True) != initial:
        save(s)


def helm(a):
    log("helm " + " ".join(a))
    a = [x for i, x in enumerate(a) if not (x == "-n" or (i > 0 and a[i - 1] == "-n"))]
    if a[0] == "pull":
        name = a[1].rsplit("/", 1)[1]
        d = Path(opt(a, "--untardir")) / name
        d.mkdir(parents=True, exist_ok=True)
        (d / "Chart.yaml").write_text(f"name: {name}\n")
        (d / "argocd-values.yaml").write_text("global: {}\n")
    elif a[0] == "template":
        print(
            os.environ.get(
                "STUB_RENDER", "kind: Application\nmetadata:\n  name: root\n"
            )
        )
    elif a[0] == "status":
        st = D / "helm-status"
        if not st.exists():
            sys.exit(1)
        print(json.dumps({"info": {"status": st.read_text()}}))
    elif a[0] == "upgrade":
        (D / "helm-status").write_text("deployed")
    elif a[0] in ("repo", "registry"):
        if a[0] == "registry":
            sys.stdin.read()


def curl(a):
    url = [x for x in a if x.startswith("http")][-1]
    log("curl " + url)
    out = opt(a, "-o")
    if url == "https://api.ipify.org":
        sys.stdout.write(os.environ.get("STUB_RUNNER_IP", "198.51.100.7"))
    elif url.endswith("/key/generate") or url.endswith("/user/new"):
        data = opt(a, "--data-binary", "")
        req = (
            json.loads(Path(data[1:]).read_text())
            if data.startswith("@") and Path(data[1:]).exists()
            else {}
        )
        (
            D
            / f"llm-{'-'.join(url.rsplit('/', 2)[1:])}-{req.get('key_alias', '')}.json"
        ).write_text(json.dumps(req))
        alias = req.get("key_alias", "hub-agents")
        Path(out).write_text(
            json.dumps(
                {
                    "key": f"sk-{alias}"
                    if alias.startswith("control-api-")
                    else "sk-hub-agents-virtual"
                }
            )
        )
        sys.stdout.write("200")
    elif url.endswith("/api/tokens"):  # a hub-agent token per hub seat, returned once
        data = opt(a, "--data-binary", "")
        req = (
            json.loads(Path(data[1:]).read_text())
            if data.startswith("@") and Path(data[1:]).exists()
            else {}
        )
        (D / f"capi-token-{req.get('persona', '')}.json").write_text(json.dumps(req))
        Path(out).write_text(
            json.dumps(
                {
                    "id": f"h-{req.get('persona', '')}",
                    "token": f"axh_{req.get('persona', '')}_token",
                }
            )
        )
        sys.stdout.write("201")
    elif url.endswith("/api/scopes"):  # a stored hub-agent token checked as itself
        sys.stdout.write("401" if os.environ.get("STUB_STALE_KEYS") else "200")
    elif url.endswith("/api/tenants/hub/tokens"):
        Path(out).write_text(json.dumps({"id": "t1", "token": "axt_hub_token"}))
        sys.stdout.write("201")
    elif re.search(r"/api/tenants/[a-z0-9-]+/tokens$", url):
        # The Control API stores a tenant token in the tenant vault itself (kv-<prefix>-t-<sha1(slug)[:8]>).
        slug = url.rsplit("/", 2)[1]
        if not os.environ.get("STUB_NO_TENANT_TOKEN"):
            v = (
                D
                / "kv"
                / f"kv-{os.environ.get('STUB_PREFIX', 'ax1')}-t-{hashlib.sha1(slug.encode()).hexdigest()[:8]}"
            )
            v.mkdir(parents=True, exist_ok=True)
            (v / "tenant--CONTROL-API-TOKEN").write_text(f"axt_{slug}_token")
        Path(out).write_text(
            json.dumps(
                {
                    "id": "t2",
                    "slug": slug,
                    "secret": {"name": f"tenant--{slug}--CONTROL_API_TOKEN"},
                }
            )
        )
        sys.stdout.write("201")
    elif url.endswith("/api/tenants"):
        Path(out).write_text(json.dumps({"tenants": []}))
        sys.stdout.write("200")
    elif url.endswith(
        "/key/info"
    ):  # a stored LiteLLM key checked as itself (STUB_STALE_KEYS: a re-created proxy)
        sys.stdout.write("401" if os.environ.get("STUB_STALE_KEYS") else "200")
    elif "/audit?limit=1" in url:  # a stored Control API tenant token checked as itself
        sys.stdout.write("401" if os.environ.get("STUB_STALE_KEYS") else "200")
    else:
        sys.exit(0)


def main():
    tool = Path(sys.argv[0]).name
    args = sys.argv[1:]
    if tool == "az":
        az(args)
    elif tool == "kubectl":
        kubectl(args)
    elif tool == "helm":
        helm(args)
    elif tool == "curl":
        curl(args)
    elif tool in ("kubelogin", "argocd", "gh"):
        log(f"{tool} " + " ".join(args))
        if tool == "argocd" and os.environ.get("STUB_ARGOCD_FAIL"):
            sys.exit(1)
        if tool == "argocd" and os.environ.get("STUB_ARGOCD_DEGRADED_ONCE"):
            flag = D / "argocd-degraded-once"
            if (
                not flag.exists()
            ):  # the first wait sees a transient Degraded, the next one succeeds
                flag.write_text("x")
                print(
                    '{"level":"fatal","msg":"application \'axle-platform\' health state has transitioned from Progressing to Degraded"}'
                )
                sys.exit(20)
        if tool == "gh":
            created_file = D / "pr-created"
            if args[:2] == ["pr", "view"]:
                ref = args[2] if len(args) > 2 and not args[2].startswith("-") else ""
                created_refs = (
                    set(created_file.read_text().splitlines())
                    if created_file.exists()
                    else set()
                )
                exists = bool(os.environ.get("STUB_PR_EXISTS")) or (
                    ref in created_refs if ref else bool(created_refs)
                )
                if not exists:
                    sys.exit(1)
                if "--jq" in args and opt(args, "--jq") == ".url":
                    print("https://github.com/example-org/example-fleet/pull/1")
                elif "--json" in args:
                    print(
                        json.dumps(
                            {
                                "number": int(os.environ.get("STUB_PR_NUMBER", "7")),
                                "url": "https://github.com/example-org/example-fleet/pull/1",
                                "headRefOid": os.environ.get("STUB_PR_SHA", "deadbeef"),
                            }
                        )
                    )
            elif args[:2] == ["pr", "create"]:
                head = opt(args, "--head") or "1"
                existing = (
                    created_file.read_text().splitlines()
                    if created_file.exists()
                    else []
                )
                if head not in existing:
                    existing.append(head)
                    created_file.write_text("\n".join(existing) + "\n")
                if os.environ.get("STUB_PR_BODY_LOG") and "--body" in args:
                    Path(os.environ["STUB_PR_BODY_LOG"]).write_text(opt(args, "--body"))
                print("https://github.com/example-org/example-fleet/pull/1")
            elif args[:2] == ["pr", "edit"]:
                if os.environ.get("STUB_PR_BODY_LOG") and "--body" in args:
                    Path(os.environ["STUB_PR_BODY_LOG"]).write_text(opt(args, "--body"))
            elif args[:2] == ["pr", "list"]:
                print(os.environ.get("STUB_OPEN_RELEASE_PRS", "[]"))
            elif args[:2] == ["pr", "close"]:
                if os.environ.get("STUB_PR_CLOSE_FAIL"):
                    sys.exit(1)
            elif args[:2] == ["pr", "merge"]:
                if os.environ.get("STUB_PR_MERGE_FAIL"):
                    sys.exit(1)
            elif args[:2] == ["repo", "view"]:
                if "--jq" in args and opt(args, "--jq") == ".nameWithOwner":
                    print("example-org/example-fleet")
                else:
                    print(json.dumps({"nameWithOwner": "example-org/example-fleet"}))
            elif args[:1] == ["api"]:
                endpoint = args[1] if len(args) > 1 else ""
                if "actions/workflows/ci.yml/runs" in endpoint:
                    conclusion = os.environ.get(
                        "STUB_CI_CONCLUSION",
                        os.environ.get("STUB_CHECKS_CONCLUSION", "success"),
                    )
                    print(
                        json.dumps(
                            {
                                "total_count": 1,
                                "workflow_runs": [
                                    {
                                        "id": 101,
                                        "status": "completed",
                                        "conclusion": conclusion,
                                    }
                                ],
                            }
                        )
                    )
                elif endpoint.endswith("/check-runs") or any(
                    "check-runs" in a for a in args
                ):
                    if os.environ.get("STUB_CHECKS_EMPTY"):
                        print(json.dumps({"total_count": 0, "check_runs": []}))
                    else:
                        conclusion = os.environ.get(
                            "STUB_GH_CHECK_CONCLUSION",
                            os.environ.get("STUB_CHECKS_CONCLUSION", "success"),
                        )
                        print(
                            json.dumps(
                                {
                                    "total_count": 1,
                                    "check_runs": [
                                        {
                                            "id": 201,
                                            "name": "guards",
                                            "status": "completed",
                                            "conclusion": conclusion,
                                        }
                                    ],
                                }
                            )
                        )
    else:
        sys.exit(f"unknown stub {tool}")


if __name__ == "__main__":
    main()

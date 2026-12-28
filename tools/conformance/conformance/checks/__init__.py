"""Check registry. A check is a function (ctx, rec) registered with @check(name, title, requires=...).

requires names what the check needs; an unmet requirement SKIPs the check with the reason before it runs:
  kubectl, helm, bash      the binary on PATH
  secret-store             az (azure) or gcloud (gcp) on PATH, for Key Vault / Secret Manager reads
  control-api              the hub token is readable (--hub-token-from) and the Control API answers
  operator-token           AXLE_OPERATOR_TOKEN (a hub-admin person's access token) is set
  tenant                   at least one tenant selected (--tenant, else the roster canary)
A check records evidence with rec.ok / rec.bad / rec.note / rec.skip; any rec.bad (or a CheckError) makes it FAIL;
Skip, or a rec.skip for a part that could not run here (an image without the A2/A3 modules), makes it SKIP with that
reason while its ok lines stay in the evidence; otherwise it PASSes.
"""

from ..context import Skip

REGISTRY = {}
ORDER = []


class Check:
    def __init__(self, name, title, fn, requires):
        self.name = name
        self.title = title
        self.fn = fn
        self.requires = tuple(requires)


def check(name, title, requires=()):
    def deco(fn):
        REGISTRY[name] = Check(name, title, fn, requires)
        ORDER.append(name)
        return fn

    return deco


class Recorder:
    def __init__(self, ctx, result):
        self.ctx = ctx
        self.result = result
        self.failed = False
        self.skipped = []
        self.summary = ""

    def _add(self, prefix, line):
        self.result.evidence.append(self.ctx.redact(f"{prefix}{line}")[:600])

    def ok(self, line):
        self._add("ok: ", line)

    def bad(self, line):
        self.failed = True
        if not self.summary:
            self.summary = self.ctx.redact(line)[:200]
        self._add("FAIL: ", line)

    def note(self, line):
        self._add("note: ", line)

    def skip(self, line):
        """A part of the check that cannot run on this installation; the check SKIPs (unless something FAILed)."""
        self.skipped.append(self.ctx.redact(line)[:300])
        self._add("skip: ", line)


def unmet(ctx, requires):
    """The first unmet requirement as a SKIP reason, or None."""
    for req in requires:
        if req in ("kubectl", "helm", "bash") and not ctx.have(req):
            return f"{req} is not installed"
        if req == "secret-store":
            b = "az" if ctx.provider == "azure" else "gcloud"
            if not ctx.have(b):
                return f"{b} is not installed ({'Key Vault' if b == 'az' else 'Secret Manager'} reads)"
        if req == "tenant" and not ctx.tenants:
            return "no tenant selected (--tenant) and the fleet roster has no canary"
        if req == "operator-token":
            try:
                ctx.operator_token()
            except Skip as e:
                return str(e)
        if req == "control-api":
            if not ctx.hub_url and not ctx.have("kubectl"):
                return "no --hub-url and kubectl is not installed (port-forward to the Control API)"
            if ctx.hub_token_from in ("kv", "sm") and not ctx.have(
                "az" if ctx.hub_token_from == "kv" else "gcloud"
            ):
                return f"{'az' if ctx.hub_token_from == 'kv' else 'gcloud'} is not installed (hub token from {ctx.hub_token_from})"
            try:
                ctx.hub_token()
            except Skip as e:
                return str(e)
    return None


# isort: off
# Importing a check module registers it. This order is the report order.
from . import cluster, identity, edge, hub, backup, tenant  # noqa: E402,F401
# isort: on

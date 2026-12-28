"""litellm-probe-gate, operator-principal, hub-conversation, spend-report: the hub's own APIs. axle-mcp: the
Axle MCP from outside. gateway-signing: the governed gateway signs and every MCP server verifies (from the cluster).
operator-principal reads hub/values.yaml in every run and, when a person's token is present, probes control-api."""

import json

from ..context import CheckError, Skip
from . import check

MAX_ALIASES = 40
# rag-api's embedding width on Azure (text-embedding-3-large shortened, plan unit A10 / A12).
EMBED_DIMS = 1536
SKIP_MODES = {
    "audio_transcription": "needs an audio payload",
    "audio_speech": "needs a voice",
    "image_generation": "billed per image",
}
SPEND_WINDOW = "24h"
# Room for reasoning models (gemini-2.5-*), which spend the first tokens thinking and may return no text at 5.
COMPLETION_TOKENS = 32


def _completion(res):
    """(ok, evidence) for one chat completion response. A 200 counts when its body is a completion: JSON with a
    `choices` list and no `error`; an empty text (a reasoning model cut at max_tokens) is noted, not failed."""
    if res.status is None:
        return False, f"no answer ({res.error})"
    body = res.json()
    if res.status != 200:
        err = body.get("error") if isinstance(body, dict) else None
        err = (
            (err.get("type") or err.get("message", ""))
            if isinstance(err, dict)
            else err or res.text()[:120]
        )
        return False, f"HTTP {res.status} {str(err)[:160]}".strip()
    if not isinstance(body, dict):
        return (
            False,
            f"HTTP 200 but the body is not a JSON completion ({res.headers.get('content-type', 'no content-type')}: {res.text()[:80]!r})",
        )
    if body.get("error"):
        e = body["error"]
        return (
            False,
            f"HTTP 200 with an error body: {(e.get('message') or e.get('type')) if isinstance(e, dict) else e}"[
                :200
            ],
        )
    choices = body.get("choices")
    if not isinstance(choices, list):
        return (
            False,
            f"HTTP 200 but no choices list (keys: {', '.join(sorted(body))[:120]})",
        )
    first = (choices[0] if choices else {}) or {}
    text = (
        ((first.get("message") or {}).get("content") or "")
        if isinstance(first, dict)
        else ""
    )
    usage = (body.get("usage") or {}).get("total_tokens", "?")
    tail = (
        ""
        if text.strip()
        else f", empty text (finish_reason {first.get('finish_reason') if isinstance(first, dict) else None})"
    )
    return True, f"HTTP 200, {usage} tokens{tail}"


ALL_MODELS = "(all)"  # services/control-api/src/spendaggregate.js


def _catalog(ctx):
    """{alias or upstream model id: provider} from GET /api/llm-proxy/models. Spend groups name the model as LiteLLM
    logged it, which is the alias on some rows and the upstream id (with or without its `provider/` prefix) on others."""
    data = ctx.api_json("GET", "/api/llm-proxy/models")
    out = {}
    for m in data.get("models") or []:
        if not isinstance(m, dict) or not m.get("name"):
            continue
        prov = m.get("provider") or "unknown"
        out.setdefault(m["name"], prov)
        up = m.get("upstream") or ""
        if up:
            out.setdefault(up, prov)
            out.setdefault(up.split("/", 1)[-1], prov)
    return out


def _provider(catalog, model):
    model = str(model or "")
    if model in catalog:
        return catalog[model]
    tail = model.split("/", 1)[-1]
    if tail in catalog:
        return catalog[tail]
    return model.split("/", 1)[0] if "/" in model else "unknown"


def _failed_unmapped_attempt(g):
    """A failed call with no successful request, no tokens and no spend. Zero spend on a
    successful or unmarked row is not this case."""
    if not isinstance(g, dict):
        return False
    failed = g.get("failedRequests")
    if not isinstance(failed, (int, float)) or failed <= 0:
        return False
    successful = g.get("successfulRequests")
    if isinstance(successful, (int, float)) and successful > 0:
        return False
    if (g.get("spendUsd") or 0) > 0 or (g.get("tokens") or 0) > 0:
        return False
    return True


def _provider_groups(ctx, catalog, groups):
    """Groups that count toward the provider list. A failed unmapped attempt is noted
    by the caller and left out. A successful unknown provider, or any non-zero spend, stays in."""
    live = []
    failed = []
    for g in groups:
        if not isinstance(g, dict) or g.get("model") == ALL_MODELS:
            continue
        if (
            _failed_unmapped_attempt(g)
            and _served_by(ctx, catalog, g.get("model")) == "unknown"
        ):
            failed.append(g)
        else:
            live.append(g)
    return live, failed


def _served_by(ctx, catalog, model):
    """Provider of an alias or logged model; a complexity router's (auto) is its tier aliases' providers joined."""
    tiers = (
        ctx.fleet.router_tiers(str(model or "").split("/", 1)[-1]) if model else None
    )
    if tiers:
        provs = sorted({_provider(catalog, t) for t in tiers})
        return provs[0] if len(provs) == 1 else "+".join(provs)
    return _provider(catalog, model)


def _is_azure(provider):
    """azure or azure_ai; a router's joined tier providers (`a+b`) are Azure only when every one is."""
    return all(p.startswith("azure") for p in str(provider).split("+"))


def _probe_other(ctx, base, key, alias, mode):
    """(ok, evidence) for an embedding or rerank alias."""
    if mode == "embedding":
        body = {"model": alias, "input": ["axle conformance probe"]}
        if "text-embedding-3" in alias or alias == "embed":
            body["dimensions"] = EMBED_DIMS
        r = ctx.net.request(
            "POST",
            f"{base}/v1/embeddings",
            headers={"authorization": f"Bearer {key}"},
            body=body,
            timeout=min(60, ctx.remaining()),
        )
        data = r.json() if r.status == 200 else None
        vec = (
            ((data.get("data") or [{}])[0] or {}).get("embedding")
            if isinstance(data, dict)
            else None
        )
        if r.status != 200 or not isinstance(vec, list) or not vec:
            return False, f"embeddings HTTP {r.status} {r.text()[:120]}".strip()
        if "dimensions" in body and len(vec) != EMBED_DIMS:
            return False, f"{len(vec)} dimensions, rag-api needs {EMBED_DIMS}"
        return True, f"embedding of {len(vec)} dimensions"
    r = ctx.net.request(
        "POST",
        f"{base}/v1/rerank",
        headers={"authorization": f"Bearer {key}"},
        body={
            "model": alias,
            "query": "Which text is about invoices?",
            "top_n": 2,
            "documents": [
                "An invoice lists what a customer owes.",
                "Bananas are yellow.",
            ],
        },
        timeout=min(60, ctx.remaining()),
    )
    data = r.json() if r.status == 200 else None
    res = data.get("results") if isinstance(data, dict) else None
    return (
        (True, f"{len(res)} rerank scores")
        if isinstance(res, list) and res
        else (False, f"rerank HTTP {r.status} {r.text()[:120]}".strip())
    )


def _llm_base(ctx):
    url = ctx.env.get("AXLE_LLM_PROXY_URL", "").rstrip("/")
    return url or ctx.port_forward(ctx.platform_ns, "llm-proxy", 4000)


@check(
    "litellm-probe-gate",
    "LiteLLM readiness through GET /api/llm-proxy/health and one request per allowlisted alias with the tenant "
    "key (completion, embedding at 1,536 dimensions or rerank by the fleet catalog mode); on azure every provider serving "
    "them, and in the spend report, is Azure",
    requires=("control-api", "tenant", "secret-store"),
)
def litellm_probe_gate(ctx, rec):
    h = ctx.api_json("GET", "/api/llm-proxy/health")
    rd = h.get("readiness") or {}
    line = f"ready {h.get('ready')} live {h.get('live')} (readiness HTTP {rd.get('httpStatus')}, db {rd.get('db')}, LiteLLM {rd.get('litellmVersion')})"
    (rec.ok if h.get("ready") and h.get("live") else rec.bad)(line)

    allow = ctx.api_json("GET", "/api/llm-proxy/allowlist")
    # The fleet catalog's model_info.mode picks the request (plan unit A10); a fleet that does not say keeps the old
    # rule: chat everything except names with `embed`.
    modes = {
        m: ctx.fleet.model_mode(m)
        for m in allow.get("models") or []
        if isinstance(m, str)
    }
    aliases = [
        m for m, mode in modes.items() if mode is not None or "embed" not in m.lower()
    ]
    if not aliases:
        rec.bad(f"the tenant model allowlist (tier {allow.get('tier')}) is empty")
        return
    catalog = _catalog(ctx)
    if len(aliases) > MAX_ALIASES:
        rec.note(f"{len(aliases)} allowlisted aliases; probing the first {MAX_ALIASES}")
        aliases = aliases[:MAX_ALIASES]
    slug = ctx.tenants[0]
    key = ctx.secret(f"tenant--{slug}--LLM_PROXY_KEY")
    if not key:
        rec.bad(
            f"tenant--{slug}--LLM_PROXY_KEY could not be read from the secret store"
        )
        return
    base = _llm_base(ctx)
    for alias in aliases:
        prov = _served_by(
            ctx, catalog, alias
        )  # a complexity router: Azure when every tier alias is served by Azure
        mode = modes.get(alias) or "chat"
        if mode in SKIP_MODES:
            rec.note(f"{alias} ({prov}): {mode} not called ({SKIP_MODES[mode]})")
            if ctx.provider == "azure" and not _is_azure(prov):
                rec.bad(f"{alias} is served by provider {prov}, not Azure")
            continue
        if mode in ("embedding", "rerank"):
            ok, line = _probe_other(ctx, base, key, alias, mode)
            (rec.ok if ok else rec.bad)(f"{alias} ({prov}): {line}")
            if ctx.provider == "azure" and not _is_azure(prov):
                rec.bad(f"{alias} is served by provider {prov}, not Azure")
            continue
        r = ctx.net.request(
            "POST",
            f"{base}/v1/chat/completions",
            headers={"authorization": f"Bearer {key}"},
            body={
                "model": alias,
                "messages": [{"role": "user", "content": "Reply with the word pong."}],
                "max_tokens": COMPLETION_TOKENS,
                "stream": False,
            },
            timeout=min(60, ctx.remaining()),
        )
        ok, line = _completion(r)
        (rec.ok if ok else rec.bad)(
            f"{alias} ({prov}): "
            + (f"completion with the {slug} key, " if ok else "")
            + line
        )
        if ctx.provider == "azure" and not _is_azure(prov):
            rec.bad(f"{alias} is served by provider {prov}, not Azure")
    if ctx.provider == "azure":
        spend = ctx.api_json("GET", "/api/fleet/spend", query={"since": SPEND_WINDOW})
        # The same reading as spend-report: a router counts as its tiers, the '(all)' remainder has no provider (U17).
        live, _failed = _provider_groups(ctx, catalog, spend.get("groups") or [])
        provs = {_served_by(ctx, catalog, g.get("model")) for g in live}
        off = sorted(p for p in provs if not _is_azure(p))
        (rec.bad if off else rec.ok)(
            f"spend report ({SPEND_WINDOW}) providers: {', '.join(sorted(provs)) or 'none yet'}"
            + (f"; not Azure: {', '.join(off)}" if off else "")
        )
    rec.summary = (
        rec.summary
        or f"LiteLLM ready; {len(aliases)} aliases answered with the {slug} key"
    )


def _marker(ctx):
    return f"CONFORMANCE-OK {ctx.run_id}"


def _message(ctx):
    return (
        f"TEST (axle-conformance run {ctx.run_id}). This is a test, not a request.\n"
        "Task: none.\nTools: make no tool calls.\n"
        f"Reply with exactly this line and nothing else:\n{_marker(ctx)}\n"
        "Do not file a support request. Do not post anywhere, write anything, or contact anyone."
    )


def _rows(data):
    return (
        data
        if isinstance(data, list)
        else (data or {}).get("items") or (data or {}).get("events") or []
    )


def _thread_text(res):
    items = res.get("posts") or res.get("messages") or res.get("replies") or []
    return "\n".join(
        str(i.get("message") or i.get("text") or i.get("body") or "")
        for i in items
        if isinstance(i, dict)
    ), len(items)


def _dig(d, path, default=None):
    cur = d
    for part in path.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return default
        cur = cur[part]
    return default if cur is None else cur


def _audiences(op):
    aud = op.get("audience") if isinstance(op, dict) else None
    if isinstance(aud, str) and aud:
        return [aud]
    if isinstance(aud, list):
        return [str(a) for a in aud if a]
    return []


def _api_error(data, text):
    if isinstance(data, dict):
        err = data.get("error") or data.get("message") or ""
        if isinstance(err, dict):
            err = err.get("message") or err.get("type") or ""
        if err:
            return str(err)
    return text or ""


@check(
    "operator-principal",
    "hub/values.yaml controlApi.operator accepts a human token (hub realm, "
    "control-api audience, hub-admin group), and GET /api/tenants with that token is 200. A bare 401 invalid token "
    "means the issuer is missing; a 403 names a missing hub-admin group. On Azure the Entra group claim, the MFA "
    "claim check, read-only hub chat and runners, and the runner-controller choice are part of the same check.",
    requires=(),
)
def operator_principal(ctx, rec):
    hub = ctx.fleet.hub or {}
    op = _dig(hub, "controlApi.operator") or {}
    if not isinstance(op, dict) or op.get("enabled") is not True:
        rec.bad(
            "hub/values.yaml controlApi.operator.enabled is not true: control-api has no OIDC issuer and rejects "
            "every human token with 401 invalid token and no reason (auth.js). Re-render hub/values.yaml from this release."
        )
    else:
        rec.ok("controlApi.operator.enabled")
    realms = op.get("realms") if isinstance(op, dict) else None
    if not any(
        isinstance(r, dict) and r.get("binding") == "hub" for r in (realms or [])
    ):
        rec.bad(
            "controlApi.operator.realms has no binding hub, so OIDC_ISSUERS does not name the hub realm and every "
            "human token is 401 invalid token"
        )
    else:
        rec.ok("operator realm binding hub")
    aud = _audiences(op)
    # The browser token targets the MCP edge. That edge exchanges it and forwards
    # a control-api token (runbooks/axle-mcp-oauth.md); requiring the browser
    # audience here incorrectly asks installations to broaden backend trust.
    if "control-api" not in aud:
        rec.bad(
            f"controlApi.operator.audience {aud} is missing control-api "
            "(the Axle MCP exchanges the browser token for control-api). "
            "Without control-api the exchanged token is 401 invalid token: audience not accepted"
        )
    else:
        rec.ok("audience control-api (MCP edge exchanges the browser token)")
    roles = (
        op.get("groupRoles")
        if isinstance(op, dict) and isinstance(op.get("groupRoles"), dict)
        else {}
    )
    admins = sorted(g for g, role in roles.items() if role == "hub-admin")
    if not admins:
        rec.bad(
            "controlApi.operator.groupRoles maps no group to hub-admin, so a valid token is "
            "403 human principal is in no hub-admin group"
        )
    else:
        rec.ok("hub-admin group " + ", ".join(admins))
    provider = ctx.fleet.chat_provider
    if provider != "mattermost" and _dig(hub, "mentionRouter.enabled") is True:
        rec.bad(
            f"mentionRouter.enabled is true with controlApi.chat.provider {provider}. The mention queue is "
            "Mattermost-only and the chart render fails. Set mentionRouter.enabled false; a Teams hub takes "
            "mentions on the hub gateway msteams channel."
        )
    elif provider != "mattermost":
        rec.ok(f"mention router off with provider {provider}")
    if ctx.provider == "azure":
        mfa = (
            op.get("mfa")
            if isinstance(op, dict) and isinstance(op.get("mfa"), dict)
            else {}
        )
        if mfa.get("required") is not False:
            rec.bad(
                "controlApi.operator.mfa.required must be false on Azure: Entra Conditional Access is the second "
                "factor and the token has no amr, so a required claim check is 403 for every human"
            )
        else:
            rec.ok("mfa claim check off (Entra Conditional Access)")
        if admins:
            idps = _dig(hub, "keycloak.realmBootstrap.hubRealm.identityProviders") or []
            ms = next(
                (
                    i
                    for i in idps
                    if isinstance(i, dict) and i.get("alias") == "microsoft"
                ),
                None,
            )
            claim = (ms or {}).get("groupClaim") if isinstance(ms, dict) else None
            claim = claim if isinstance(claim, dict) else {}
            if claim.get("group") not in admins:
                rec.bad(
                    f"the hub realm microsoft broker groupClaim.group is {claim.get('group')!r}, not one of the "
                    f"hub-admin groups ({', '.join(admins)}). Entra axle-hub-admins must map to that Keycloak group "
                    "or the token is 403."
                )
            elif not claim.get("value"):
                rec.bad(
                    "the hub realm microsoft broker groupClaim.value is empty: that is the Entra axle-hub-admins "
                    "object id. Without it the group is never on the token and control-api answers 403."
                )
            else:
                rec.ok(f"Entra group claim maps to {claim['group']}")
            groups = _dig(hub, "keycloak.realmBootstrap.hubRealm.groups") or []
            if (
                isinstance(groups, list)
                and claim.get("group")
                and claim.get("group") not in groups
            ):
                rec.bad(
                    f"keycloak hubRealm.groups does not include {claim['group']}, so the Entra claim has no group to join"
                )
        if provider == "teams":
            tools = _dig(hub, "controlApi.chat.teams.tools") or {}
            if not isinstance(tools, dict) or tools.get("enabled") is not True:
                rec.bad(
                    "controlApi.chat.teams.tools.enabled is not true: MCP_AXLE_HUB_CHAT_ENABLED stays false on this "
                    "Teams hub. Re-render, or set tools.enabled true and allowWrites false."
                )
            elif tools.get("allowWrites") is True:
                rec.note("hub chat writes are on (allowWrites true)")
                rec.ok("hub chat tools enabled")
            else:
                rec.ok("hub chat tools read-only (allowWrites false)")
        hr = hub.get("hubRunners") if isinstance(hub.get("hubRunners"), dict) else {}
        if hr.get("enabled") is not True:
            rec.bad(
                "hubRunners.enabled is not true: MCP_AXLE_RUNNERS_ENABLED stays false and runners_list is absent. "
                "Re-render so the read-only default (allowWrites false) is in hub/values.yaml."
            )
        elif hr.get("allowWrites") is True:
            rec.note("hubRunners.allowWrites is true: runners_create is advertised")
            rec.ok("hub runners MCP enabled")
        else:
            rec.ok("hub runners MCP read-only (list and get)")
        if _dig(hub, "runners.enabled") is True:
            rec.ok("runner controller is on (runners.enabled true)")
        else:
            rec.note(
                "runner controller is off (runners.enabled false). runners_list returns 503 until install.yaml "
                "sets runners.controller true and the fleet is re-rendered. That is the recorded choice, not a missing setting."
            )
    try:
        ctx.operator_token()
    except Skip as skipped:
        rec.skip(
            "live probe needs an operator token: sign in to the Axle MCP as a hub admin and re-run with "
            "AXLE_OPERATOR_TOKEN. 401 invalid token means control-api has no OIDC issuer or rejected the audience; "
            "403 human principal is in no hub-admin group means the account is missing from the hub-admin group "
            f"(on Entra, axle-hub-admins). {skipped}"
        )
        return
    res = ctx.api("GET", "/api/tenants", token="operator")
    data = res.json() if res.status is not None else None
    err = _api_error(
        data, (res.text() if res.status is not None else "") or (res.error or "")
    )
    if res.status == 200:
        rec.ok("GET /api/tenants with the operator token: 200 (human token accepted)")
        if not rec.failed:
            rec.summary = "operator token accepted"
        return
    if res.status == 401 and err.strip() in ("invalid token", "invalid token."):
        rec.bad(
            "GET /api/tenants: 401 invalid token with no reason. control-api has no OIDC issuer (OIDC_ISSUERS unset): "
            "controlApi.operator is missing or the pod has not rolled onto it. A 403 would mean the token was "
            "accepted and the hub-admin group is missing."
        )
        return
    if res.status == 401 and "audience" in err:
        rec.bad(
            f"GET /api/tenants: 401 {err}. The token aud is not in controlApi.operator.audience "
            "(need mcp-axle and control-api). This is not a missing group: a missing group is 403."
        )
        return
    if res.status == 401 and "issuer" in err:
        rec.bad(
            f"GET /api/tenants: 401 {err}. The token issuer is not a controlApi.operator realm (binding hub). "
            "This is not a missing group: a missing group is 403."
        )
        return
    if res.status == 401:
        rec.bad(
            f"GET /api/tenants: 401 {err or 'rejected'}. The human token was not accepted. "
            "A missing hub-admin group is 403, not 401."
        )
        return
    if res.status == 403 and "no hub-admin group" in err:
        rec.bad(
            f"GET /api/tenants: 403 {err}. The token was accepted (not 401) and the account is in no hub-admin group. "
            "On Entra add the operator to axle-hub-admins (Terraform hub_admin_members when that group is "
            "Terraform-owned), then sign in again so the token carries the group."
        )
        return
    if res.status == 403 and "multi-factor" in err:
        rec.bad(
            f"GET /api/tenants: 403 {err}. On Azure set controlApi.operator.mfa.required false: Entra Conditional "
            "Access is the second factor and the token has no amr claim."
        )
        return
    rec.bad(
        f"GET /api/tenants with the operator token: HTTP {res.status if res.status is not None else res.error} {err[:200]}".strip()
    )


@check(
    "hub-conversation",
    "POST /api/conversations to main on the hub and to each selected tenant (spoke-acceptance pattern): "
    "the reply read from the audit within the time box, and present on the hub chat transport",
    requires=("control-api", "operator-token"),
)
def hub_conversation(ctx, rec):
    if ctx.fleet.chat_provider == "none":
        raise Skip(
            "controlApi.chat.provider is none: the hub has no chat transport and refuses conversations"
        )
    hub_slug = "hub"
    targets = [(None, hub_slug)] + [(t, t) for t in ctx.tenants]
    started = []
    for slug, audit_slug in targets:
        body = {"persona": "main", "message": _message(ctx)}
        if slug:
            body["slug"] = slug
        label = f"{'tenant ' + slug if slug else 'hub'} main"
        res = ctx.api("POST", "/api/conversations", body=body, token="operator")
        data = res.json() or {}
        if res.status not in (200, 201) or not data.get("conversationId"):
            rec.bad(
                f"{label}: POST /api/conversations HTTP {res.status} {data.get('code') or data.get('error') or ''} {str(data.get('message', ''))[:160]}".strip()
            )
            continue
        rec.note(
            f"{label}: conversation {data['conversationId']} thread {data.get('threadId')}"
        )
        started.append(
            {
                "label": label,
                "slug": audit_slug,
                "conv": data["conversationId"],
                "thread": data.get("threadId"),
                "directive": None,
                "done": None,
            }
        )

    pending = list(started)
    while pending and ctx.remaining() > 5:
        for s in list(pending):
            if not s["directive"]:
                rows = _rows(
                    ctx.api_json(
                        "GET",
                        f"/api/tenants/{s['slug']}/audit",
                        query={"event": "directive.created", "limit": 50},
                    )
                )
                hit = next(
                    (
                        r
                        for r in rows
                        if (r.get("data") or {}).get("ticket") == s["conv"]
                    ),
                    None,
                )
                if hit:
                    s["directive"] = hit.get("subject")
            if s["directive"]:
                for ev in ("directive.done", "directive.failed"):
                    rows = _rows(
                        ctx.api_json(
                            "GET",
                            f"/api/tenants/{s['slug']}/audit",
                            query={"event": ev, "q": s["directive"], "limit": 5},
                        )
                    )
                    if rows:
                        s["done"] = (ev, rows[0])
                        pending.remove(s)
                        break
        if pending:
            ctx.sleep(5)

    marker = _marker(ctx)
    for s in started:
        if not s["done"]:
            rec.bad(
                f"{s['label']}: no directive.done within the time box (directive {s['directive'] or 'not created'})"
            )
            continue
        ev, row = s["done"]
        result = (row.get("data") or {}).get("result") or {}
        reply = str(result.get("reply") or "")
        if ev == "directive.failed":
            rec.bad(
                f"{s['label']}: directive.failed {str((row.get('data') or {}).get('error', ''))[:160]}"
            )
            continue
        if marker in reply:
            rec.ok(
                f"{s['label']}: reply in the audit ({result.get('durationMs', '?')} ms, cost {(result.get('usage') or {}).get('cost', '?')} USD)"
            )
        else:
            rec.bad(f"{s['label']}: reply without the marker: {reply[:160]!r}")
            continue
        if not s["thread"]:
            rec.bad(f"{s['label']}: the conversation has no hub thread id")
            continue
        try:
            th = ctx.api_json(
                "POST",
                "/api/hub/chat",
                body={
                    "name": "hub_chat_get_thread",
                    "arguments": {"threadId": s["thread"]},
                },
                token="operator",
            )
        except CheckError as e:
            rec.bad(f"{s['label']}: hub_chat_get_thread: {e}")
            continue
        text, n = _thread_text(th)
        (rec.ok if marker in text else rec.bad)(
            f"{s['label']}: reply {'present' if marker in text else 'NOT present'} on the {th.get('provider', ctx.fleet.chat_provider)} thread ({n} posts)"
        )
    rec.summary = (
        rec.summary
        or f"{len(started)} conversations answered and on the {ctx.fleet.chat_provider} thread"
    )


SPEND_KEYS = {
    "since": str,
    "until": str,
    "window": str,
    "generatedAt": str,
    "source": str,
    "truncated": bool,
    "tenants": list,
    "groups": list,
    "unavailable": dict,
}
TENANT_KEYS = {
    "slug": str,
    "spendUsd": (int, float),
    "requests": (int, float),
    "tokens": (int, float),
}
# The JSON answer's groups are window totals (fleetspend.js windowGroups: tenant x key alias x model x persona); the
# per-day rows (`day`) are only in shape=rows, the Pulse dataset.
GROUP_KEYS = {
    "tenant": str,
    "keyAlias": str,
    "model": str,
    "persona": str,
    "spendUsd": (int, float),
    "requests": (int, float),
    "tokens": (int, float),
}


def _missing(obj, keys):
    return [
        f"{k} ({t.__name__ if isinstance(t, type) else 'number'})"
        for k, t in keys.items()
        if not isinstance(obj.get(k), t)
    ]


def _shape(rec, where, obj, keys):
    bad = _missing(obj, keys)
    if bad:
        rec.bad(f"{where}: missing or mistyped {', '.join(bad)}")
    return not bad


def _shape_all(rec, where, items, keys, label):
    """One evidence line per distinct defect across a list, with the count and the first index."""
    seen = {}
    for i, it in enumerate(items):
        bad = tuple(_missing(it if isinstance(it, dict) else {}, keys))
        if bad:
            first, n = seen.get(bad, (label(i, it), 0))
            seen[bad] = (first, n + 1)
    for bad, (first, n) in seen.items():
        rec.bad(
            f"{where}: {n} of {len(items)} missing or mistyped {', '.join(bad)} (first: {first})"
        )
    return not seen


@check(
    "spend-report",
    "GET /api/fleet/spend answers the Pulse fleet-spend shape, covers every roster tenant and names its providers "
    "(Azure only on azure)",
    requires=("control-api",),
)
def spend_report(ctx, rec):
    spend = ctx.api_json("GET", "/api/fleet/spend", query={"since": SPEND_WINDOW})
    if not _shape(rec, "fleet spend", spend, SPEND_KEYS):
        return
    if spend["source"] not in ("aggregate", "spend-logs"):
        rec.bad(f"source {spend['source']!r} (aggregate or spend-logs)")
    ok_t = _shape_all(
        rec,
        "tenants",
        spend["tenants"],
        TENANT_KEYS,
        lambda i, t: t.get("slug", i) if isinstance(t, dict) else i,
    )
    ok_g = _shape_all(rec, "groups", spend["groups"], GROUP_KEYS, lambda i, g: i)
    if ok_t and ok_g:
        rec.ok(
            f"{spend['window']} window ({spend['source']}): {len(spend['tenants'])} tenants, {len(spend['groups'])} groups, shape v1"
        )
    if spend["unavailable"]:
        rec.note(f"unavailable: {', '.join(sorted(spend['unavailable']))}")
    slugs = {t.get("slug") for t in spend["tenants"]}
    missing = [t for t in ctx.fleet.tenants() if t not in slugs]
    (rec.bad if missing else rec.ok)(
        f"roster tenants in the report: {len(ctx.fleet.tenants()) - len(missing)}/{len(ctx.fleet.tenants())}"
        + (f"; missing {', '.join(missing)}" if missing else "")
    )
    catalog = _catalog(ctx)
    # '(all)' is the aggregate's remainder no per-model breakdown covers (control-api spendaggregate.js ALL_MODELS):
    # it has no provider, so it is noted and left out of the provider list (U17).
    modeled = [g for g in spend["groups"] if g.get("model") != ALL_MODELS]
    if len(modeled) < len(spend["groups"]):
        rec.note(
            f"{len(spend['groups']) - len(modeled)} group(s) without a per-model breakdown ({ALL_MODELS})"
        )
    # A router alias (auto) is logged under its own name: its tiers say who served it (U17: "not Azure: auto_router").
    # A failed unmapped attempt (no success, no tokens, no spend) is not a provider violation. A successful
    # unknown provider, and any row that spent or moved tokens, still counts.
    live, failed_unmapped = _provider_groups(ctx, catalog, modeled)
    if failed_unmapped:
        names = sorted({str(g.get("model")) for g in failed_unmapped})
        rec.note(
            f"failed unmapped attempts with no spend and no tokens (not a provider violation): {', '.join(names[:10])}"
        )
    provs = sorted({_served_by(ctx, catalog, g.get("model")) for g in live})
    unmapped = sorted(
        {
            str(g.get("model"))
            for g in live
            if _served_by(ctx, catalog, g.get("model")) == "unknown"
        }
    )
    if unmapped:
        rec.note(
            f"models without a catalog provider: {', '.join(unmapped[:10])}{' ...' if len(unmapped) > 10 else ''}"
        )
    if ctx.provider == "azure":
        off = [p for p in provs if not _is_azure(p)]
        (rec.bad if off else rec.ok)(
            f"providers: {', '.join(provs) or 'none yet'}"
            + (f"; not Azure: {', '.join(off)}" if off else "")
        )
    else:
        rec.note(f"providers: {', '.join(provs) or 'none yet'}")
    rec.summary = (
        rec.summary
        or f"{len(spend['tenants'])} tenants, providers {', '.join(provs) or 'none yet'}"
    )


@check(
    "axle-mcp",
    "Axle MCP on mcp.<zone> (what a hub admin's assistant signs in through, #1168): the RFC 9728 protected-resource "
    "metadata names this resource, the hub realm and the axle-mcp scope, and /mcp refuses an unsigned call with a "
    "WWW-Authenticate challenge that points at that metadata",
    requires=(),
)
def axle_mcp(ctx, rec):
    m = (ctx.fleet.hub or {}).get("mcpAxle") or {}
    if not m.get("enabled"):
        raise Skip(
            "hub/values.yaml mcpAxle.enabled is not true: this hub serves no Axle MCP (#1168)"
        )
    host = str(m.get("hostname") or f"mcp.{ctx.fleet.domain}").lower()
    resource = m.get("resource") or f"https://{host}/mcp"
    kc = ((ctx.fleet.hub or {}).get("keycloak") or {}).get("hostname") or ""
    t = max(5, min(15, ctx.remaining()))
    r = ctx.net.request(
        "GET", f"https://{host}/.well-known/oauth-protected-resource", timeout=t
    )
    meta = r.json() if r.status == 200 else None
    if not isinstance(meta, dict):
        raise CheckError(
            f"{host}: /.well-known/oauth-protected-resource answered {r.status if r.status is not None else r.error}: "
            "the Axle MCP is not served on this host (hub/values.yaml mcpAxle, the mcp-axle HTTPRoute)"
        )
    if meta.get("resource") == resource:
        rec.ok(f"resource {resource}")
    else:
        rec.bad(f"metadata resource is {meta.get('resource')!r}, want {resource}")
    servers = [str(x) for x in (meta.get("authorization_servers") or [])]
    if servers and (
        not kc or any(x.startswith(f"https://{kc}/realms/") for x in servers)
    ):
        rec.ok(f"authorization server {servers[0]}")
    else:
        rec.bad(
            f"authorization_servers {servers} does not name the hub realm on {kc or 'the Keycloak hostname'}"
        )
    scopes = [str(x) for x in (meta.get("scopes_supported") or [])]
    if "axle-mcp" in scopes:
        rec.ok(f"scopes_supported {', '.join(scopes)}")
    else:
        rec.bad(
            f"scopes_supported {scopes} lacks axle-mcp (mcpAxle.scopesSupported and hubRealm.dynamicClientRegistration.allowedScopes)"
        )
    r2 = ctx.net.request(
        "POST",
        resource,
        headers={
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
        },
        body={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        timeout=t,
    )
    www = r2.headers.get("www-authenticate", "")
    if r2.status == 401 and "resource_metadata" in www:
        rec.ok("/mcp without a token: 401, WWW-Authenticate names resource_metadata")
    else:
        rec.bad(
            f"/mcp without a token answered {r2.status if r2.status is not None else r2.error} (want 401 with WWW-Authenticate resource_metadata) {www[:120]}".rstrip()
        )
    rec.summary = f"{host}: protected-resource metadata, hub realm, 401 challenge"


# Axle MCP read tools the install verifier must not skip, and the write tools it must not call.
# Live calls are notes only: a failure here does not fail the install profile.
_MCP_WRITE = {
    "repos_comment",
    "repos_issue_create",
    "repos_issue_comment",
    "repos_pull_open",
    "repos_pull_state",
    "repos_pull_draft",
    "repos_pull_ready",
    "repos_pull_reviewers",
    "repos_pull_review",
    "repos_labels",
    "repos_pull_update_branch",
    "repos_branch_create",
    "repos_pull_merge",
    "requests_approve",
    "requests_reject",
    "requests_close",
    "requests_applied",
    "requests_comment",
    "hub_memory_note",
    "hub_conversation",
    "requests_cancel",
    "tenants_diagnostic_run",
    "tenants_announce",
    "planka_create_card",
    "planka_update_card",
    "planka_move_card",
    "planka_create_comment",
    "mattermost_post",
    "mattermost_reply",
    "hub_chat_post",
    "hub_chat_reply",
    "runners_create",
}


def _mcp_post(ctx, url, token, method, params, timeout):
    return ctx.net.request(
        "POST",
        url,
        headers={
            "authorization": f"Bearer {token}",
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
        },
        body={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
        timeout=timeout,
    )


@check(
    "axle-mcp-reads",
    "Each Axle MCP read tool is called once and a miss is reported. It does not fail the "
    'install: a 503 or "not configured" is a note, with the hub value that tool family needs. '
    "Without a reachable MCP endpoint the values half still runs.",
    requires=(),
)
def axle_mcp_reads(ctx, rec):
    hub = ctx.fleet.hub or {}
    ca = hub.get("controlApi") if isinstance(hub.get("controlApi"), dict) else {}
    runners = hub.get("runners") if isinstance(hub.get("runners"), dict) else {}
    families = (
        (
            "repos_*",
            bool((ca.get("repos") or {}).get("allowlist")),
            "controlApi.repos.allowlist",
        ),
        (
            "tenants_projects, fleet_projects",
            bool((ca.get("sweep") or {}).get("tenants")),
            "controlApi.sweep.tenants",
        ),
        (
            "hub_memory_*",
            (ca.get("hubMemory") or {}).get("enabled") is True,
            "controlApi.hubMemory.enabled",
        ),
        (
            "tenants_site_review*",
            bool(runners.get("tenantContentRepos")),
            "runners.tenantContentRepos",
        ),
        (
            "planka_*",
            (hub.get("hubPlanka") or {}).get("enabled") is True,
            "hubPlanka.enabled and int--planka--hub--API_KEY",
        ),
    )
    missing = []
    for label, ok, setting in families:
        if ok:
            rec.ok(f"{label}: {setting} is set")
        else:
            missing.append(setting)
            rec.note(
                f'{label} needs {setting} (expected a real answer, not "not configured")'
            )
    host = str(
        (hub.get("mcpAxle") or {}).get("hostname")
        or (f"mcp.{ctx.fleet.domain}" if ctx.fleet.domain else "")
    )
    token = ctx.env.get("AXLE_OPERATOR_TOKEN") or ""
    if not host or not token or not (hub.get("mcpAxle") or {}).get("enabled", True):
        rec.note(
            "live Axle MCP calls skipped (no mcp hostname or AXLE_OPERATOR_TOKEN). Not a gate."
        )
        rec.summary = f"values: {len(families) - len(missing)} set, {len(missing)} missing; live calls skipped"
        return
    url = f"https://{host}/mcp"
    t = max(5, min(20, ctx.remaining()))
    init = _mcp_post(
        ctx,
        url,
        token,
        "initialize",
        {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "axle-conformance", "version": "0"},
        },
        t,
    )
    if init.status != 200:
        rec.note(
            f"live calls not run: MCP initialize answered {init.status if init.status is not None else init.error}. Not a gate."
        )
        rec.summary = f"values: {len(families) - len(missing)} set, {len(missing)} missing; MCP not called"
        return
    listed = _mcp_post(ctx, url, token, "tools/list", {}, t)
    body = listed.json() if listed.status == 200 else {}
    tools = []
    result = body.get("result") if isinstance(body, dict) else None
    if isinstance(result, dict):
        tools = [
            item.get("name")
            for item in result.get("tools") or []
            if isinstance(item, dict) and item.get("name")
        ]
    if not tools:
        rec.note("tools/list returned no tools. Not a gate.")
        rec.summary = "values checked; tools/list empty"
        return
    failed = 0
    called = 0
    slug = ctx.tenants[0] if ctx.tenants else "hub"
    repo = str((ca.get("fleet") or {}).get("repo") or "fleet").split("/")[-1]
    for name in tools:
        if (
            name in _MCP_WRITE
            or name.startswith("planka_create")
            or name.startswith("planka_delete")
            or name.startswith("planka_update")
        ):
            continue
        called += 1
        args = {}
        if name.startswith("tenants_") or name in ("breakglass_list",):
            args = {"params": {"slug": slug}}
        elif name.startswith("repos_"):
            args = {"params": {"repo": repo}}
        elif name.startswith("diagnostics_"):
            args = {"params": {"ns": "hub"}}
        res = _mcp_post(
            ctx, url, token, "tools/call", {"name": name, "arguments": args}, t
        )
        text = (res.text() or "")[:180]
        if (
            res.status != 200
            or "not configured" in text.lower()
            or '"isError":true' in text.replace(" ", "")
            or '"isError": true' in text
        ):
            failed += 1
            rec.note(
                f"{name}: {res.status if res.status is not None else res.error} {text}".rstrip()
            )
    rec.summary = f"called {called} read tools, {failed} noted, not a gate; values missing: {len(missing)}"


START_LOG_BYTES = 65536


def _env_names(dep):
    spec = ((dep.get("spec") or {}).get("template") or {}).get("spec") or {}
    return {
        e.get("name") for c in spec.get("containers") or [] for e in c.get("env") or []
    }


def _start_line(ctx, ns, name, want):
    """The first JSON log line of deployment/<name> for which want(line) holds, or None. Read from the start of the log
    (--limit-bytes): the startup line is among the first; a log rotated past it is None, and the spec decides."""
    r = ctx.kubectl(
        "logs",
        "-n",
        ns,
        f"deployment/{name}",
        f"--limit-bytes={START_LOG_BYTES}",
        timeout=30,
    )
    if not r.ok:
        return None
    for line in (r.out or "").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            j = json.loads(line)
        except ValueError:
            continue
        if isinstance(j, dict) and want(j):
            return j
    return None


@check(
    "gateway-signing",
    "The governed gateway signs the tenant headers it forwards and every MCP server behind it verifies "
    'them (#1210): the gateway mounts its signing key and started with "signing":true; each MCP server mounts the public '
    "half and started with verifyingGatewaySignature:true. A server that would trust an unsigned X-Axle-Tenant, "
    "X-Axle-Persona or X-Axle-Actor FAILs",
    requires=("kubectl",),
)
def gateway_signing(ctx, rec):
    ns = ctx.platform_ns
    deps = ctx.items("deployment", "-n", ns, missing_ok=True)

    def comp(d):
        return (d["metadata"].get("labels") or {}).get("axle.dev/component")

    gws = [d for d in deps if comp(d) == "governed-gateway"]
    if not gws:
        raise Skip(
            f"no governed-gateway Deployment in {ns}: this hub runs no governed MCP"
        )
    gw = gws[0]["metadata"]["name"]
    if "SIGNING_KEY_FILE" in _env_names(gws[0]):
        rec.ok(f"{gw}: mounts its signing key (SIGNING_KEY_FILE)")
    else:
        rec.bad(
            f"{gw}: no SIGNING_KEY_FILE, so it forwards tenant headers unsigned (hub/values.yaml governedGateway.signing "
            "{enabled: true, publicKeyFromStore: true} on Azure; key platform--governed-gateway--SIGNING_KEY)"
        )
    start = _start_line(
        ctx,
        ns,
        gw,
        lambda j: j.get("type") == "axle.gateway" and j.get("msg") == "listening",
    )
    if start is None:
        rec.note(
            f"{gw}: no startup line in the first {START_LOG_BYTES // 1024} KiB of its log; judged by the Deployment spec"
        )
    elif start.get("signing") is True:
        rec.ok(f'{gw}: started with "signing":true')
    else:
        rec.bad(f'{gw}: started with "signing":{json.dumps(start.get("signing"))}')
    servers = sorted(
        (d for d in deps if comp(d) == "mcp-server"),
        key=lambda d: d["metadata"]["name"],
    )
    if not servers:
        rec.note(f"no MCP server Deployment in {ns}")
    trusting = []
    for d in servers:
        name = d["metadata"]["name"]
        mounted = "AXLE_TENANT_PUBLIC_KEY_FILE" in _env_names(d)
        start = _start_line(ctx, ns, name, lambda j: j.get("type") == "mcp.start")
        verifying = None if start is None else start.get("verifyingGatewaySignature")
        if not mounted or verifying is False:
            trusting.append(name)
            rec.bad(
                f"{name}: verifyingGatewaySignature:{json.dumps(verifying) if start else '(no start line)'}, "
                f"public key {'mounted' if mounted else 'not mounted (no AXLE_TENANT_PUBLIC_KEY_FILE)'}: it accepts "
                "unsigned X-Axle-Tenant / X-Axle-Persona / X-Axle-Actor from anything that reaches it. Set "
                "governedGateway.signing.publicKey or .publicKeyFromStore (platform--governed-gateway--PUBLIC_KEY, "
                "minted by the install secrets step) and restart the server"
            )
        elif verifying is True:
            rec.ok(f"{name}: verifyingGatewaySignature:true")
        else:
            rec.ok(
                f"{name}: public key mounted (no start line in the first {START_LOG_BYTES // 1024} KiB of its log)"
            )
    if not rec.failed:
        rec.summary = f"{gw} signs; {len(servers)} MCP server(s) verify"
    elif trusting:
        rec.summary = (
            f"MCP servers trusting unsigned tenant headers: {', '.join(trusting)}"
        )

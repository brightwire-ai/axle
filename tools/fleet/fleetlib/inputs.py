"""The generator's three inputs: Terraform outputs, install answers, release pins (plan unit A16).

fleet-inputs.json is `terraform output -json` of terraform/azure/envs/_template (each output as
{"sensitive", "type", "value"}; a flat {name: value} map is accepted too). The generator refuses an output it
does not know (a Terraform root newer than the generator: use the generator of the same release) and a missing
output it needs, naming each one, so a fleet is never rendered from a partial or mismatched apply.
"""

from __future__ import annotations

import hashlib
import json
import re

from . import yamlio

# Every output of terraform/azure/envs/_template/outputs.tf (tests/test_inputs.py keeps this equal to the file).
KNOWN_OUTPUTS = {
    "hibernation_workflow_id",
    "hibernation_workflow_name",
    "subscription_id",
    "tenant_id",
    "location",
    "name_prefix",
    "profile",
    "resource_group_names",
    "cluster_name",
    "get_credentials_command",
    "oidc_issuer_url",
    "node_resource_group",
    "aks_api_server_service_ip",
    "aks_pod_cidr",
    "subnet_cidrs",
    "azure_api_cidrs",
    "workload_identity_bindings",
    "identity_client_ids",
    "github_federated_subjects",
    "mcp_server_tenants",
    "platform_key_vault_name",
    "platform_key_vault_uri",
    "admin_key_vault_name",
    "admin_key_vault_uri",
    "tenant_key_vault_names",
    "tenant_key_vault_uris",
    "storage_account_name",
    "storage_blob_endpoint",
    "hub_container_names",
    "tenant_container_names",
    "postgres_fqdn",
    "postgres_admin_login",
    "postgres_admin_password_secret_name",
    "postgres_subnet_cidr",
    "postgres_ca_bundle",
    "postgres_platform_databases",
    "postgres_platform_secret_names",
    "postgres_servers",
    "mysql_fqdn",
    "mysql_subnet_cidr",
    "mysql_ca_bundle",
    "mysql_admin_password_secret_name",
    "dns_zone_name",
    "dns_name_servers",
    "auth_hostname",
    "hub_hostname",
    "edge_type",
    "edge_public_ip",
    "edge_hostname",
    "agc_id",
    "agc_frontend_name",
    "agc_subnet_cidr",
    "ngf_namespace",
    "ngf_service_annotations",
    "egress_public_ip",
    "acr_login_server",
    "foundry_endpoint",
    "foundry_openai_endpoint",
    "foundry_deployment_names",
    "foundry_deployments",
    "foundry_roles",
    "foundry_services_endpoint",
    "foundry_api_key_secret_name",
    "foundry_project_name",
    "log_analytics_workspace_id",
    "platform_cloud_azure",
    "entra_application_client_ids",
    "entra_bots",
    "entra_group_object_ids",
    "entra_hub_admins_group_object_id",
    "entra_key_vault_secrets",
    "entra_admin_consent_urls",
    "entra_spoke_bot_read_flags",
    "teams_manifest_inputs",
    "hub_teams_manifest_inputs",
    "m365_post_consent_inputs",
    "graph_permissions",
}

# Outputs the generator reads; each must be present (null allowed where the edge flavour or MySQL make it so).
REQUIRED_OUTPUTS = {
    "subscription_id",
    "tenant_id",
    "name_prefix",
    "profile",
    "resource_group_names",
    "cluster_name",
    "aks_api_server_service_ip",
    "aks_pod_cidr",
    "azure_api_cidrs",
    "workload_identity_bindings",
    "identity_client_ids",
    "mcp_server_tenants",
    "platform_key_vault_name",
    "platform_key_vault_uri",
    "admin_key_vault_name",
    "tenant_key_vault_uris",
    "storage_account_name",
    "hub_container_names",
    "tenant_container_names",
    "postgres_fqdn",
    "postgres_admin_login",
    "postgres_subnet_cidr",
    "postgres_ca_bundle",
    "mysql_fqdn",
    "mysql_subnet_cidr",
    "mysql_ca_bundle",
    "dns_zone_name",
    "auth_hostname",
    "hub_hostname",
    "edge_type",
    "edge_public_ip",
    "edge_hostname",
    "agc_id",
    "agc_frontend_name",
    "agc_subnet_cidr",
    "ngf_namespace",
    "ngf_service_annotations",
    "acr_login_server",
    "foundry_openai_endpoint",
    "foundry_deployment_names",
    "entra_hub_admins_group_object_id",
}
NULLABLE = {
    "hibernation_workflow_id",
    "hibernation_workflow_name",
    "mysql_fqdn",
    "mysql_subnet_cidr",
    "mysql_ca_bundle",
    "edge_public_ip",
    "edge_hostname",
    "agc_id",
    "agc_frontend_name",
    "agc_subnet_cidr",
    "ngf_namespace",
    "ngf_service_annotations",
}
# PEM bundles are the only outputs that may contain newlines. Every other string
# and every mapping key must be a single line of printable ASCII.
PEM_OUTPUTS = {"postgres_ca_bundle", "mysql_ca_bundle"}
_PRINTABLE = re.compile(r"^[\x20-\x7e]*$")
_PEM_BODY = re.compile(r"^[A-Za-z0-9+/=]+$")
_PEM_BLOCK = (
    r"-----BEGIN CERTIFICATE-----\n"
    r"(?:[A-Za-z0-9+/=]+\n)+"
    r"-----END CERTIFICATE-----"
)
_PEM = re.compile(rf"^{_PEM_BLOCK}(?:\n+{_PEM_BLOCK})*\n?$")


class InputError(ValueError):
    pass


def canonical_sha256(value) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def load_outputs(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        raise InputError(
            f"{path}: not readable as JSON ({e}); write it with `terraform output -json > {path}`"
        ) from e
    if not isinstance(raw, dict):
        raise InputError(f"{path}: expected a JSON object of Terraform outputs")
    out = {}
    for name, entry in raw.items():
        out[name] = (
            entry["value"]
            if isinstance(entry, dict) and set(entry) >= {"value"} and "type" in entry
            else entry
        )
    unknown = sorted(set(out) - KNOWN_OUTPUTS)
    # `terraform output -json` leaves out every output whose value is null (U17: the agc_* outputs on an ngf edge, the
    # mysql_* outputs without MySQL), so an absent nullable output is a null one.
    for name in NULLABLE - set(out):
        out[name] = None
    missing = sorted(REQUIRED_OUTPUTS - set(out))
    problems = []
    if unknown:
        problems.append(
            "unknown output(s) "
            + ", ".join(unknown)
            + " (the Terraform root is newer than this generator; use tools/fleet from the same release)"
        )
    if missing:
        problems.append(
            "missing output(s) "
            + ", ".join(missing)
            + " (apply terraform/azure/envs/_template of this release, then `terraform output -json` again)"
        )
    nulls = sorted(
        n for n in REQUIRED_OUTPUTS & set(out) if out[n] is None and n not in NULLABLE
    )
    if nulls:
        problems.append(
            "output(s) " + ", ".join(nulls) + " are null (the apply did not finish)"
        )
    if problems:
        raise InputError(f"{path}: " + "; ".join(problems))
    edge = out["edge_type"]
    if edge not in ("agc", "ngf"):
        raise InputError(f"{path}: edge_type must be agc or ngf, got {edge!r}")
    need = (
        ["agc_id", "agc_frontend_name", "agc_subnet_cidr"]
        if edge == "agc"
        else ["ngf_namespace", "ngf_service_annotations"]
    )
    empty = [n for n in need if not out.get(n)]
    if empty:
        raise InputError(f"{path}: edge_type {edge} needs output(s) {', '.join(empty)}")
    if not re.fullmatch(r"[a-z][a-z0-9]{2,5}", str(out["name_prefix"])):
        raise InputError(
            f"{path}: name_prefix {out['name_prefix']!r} is not a Terraform name_prefix"
        )
    problems = _format_problems(out)
    if problems:
        raise InputError(f"{path}: " + "; ".join(problems))
    return out


def _format_problems(outputs: dict) -> list[str]:
    problems = []
    for name, value in outputs.items():
        problems.extend(_value_problems(value, name, pem=name in PEM_OUTPUTS))
    return problems


def _value_problems(value, where: str, *, pem: bool) -> list[str]:
    if value is None or isinstance(value, (bool, int, float)):
        return []
    if isinstance(value, str):
        if pem:
            if not _PEM.fullmatch(value) or any(
                not _PEM_BODY.fullmatch(line)
                for line in value.splitlines()
                if line and not line.startswith("-----")
            ):
                return [
                    f"{where} is not a PEM certificate bundle "
                    "(BEGIN/END lines and base64 body only)"
                ]
            return []
        if "\n" in value or "\r" in value:
            return [f"{where} contains a newline"]
        if not _PRINTABLE.fullmatch(value):
            return [f"{where} contains a character outside the expected pattern"]
        return []
    if isinstance(value, list):
        problems = []
        for i, item in enumerate(value):
            problems.extend(_value_problems(item, f"{where}[{i}]", pem=False))
        return problems
    if isinstance(value, dict):
        problems = []
        for key, item in value.items():
            key_s = str(key)
            if "\n" in key_s or "\r" in key_s:
                problems.append(f"{where} key contains a newline")
            elif not _PRINTABLE.fullmatch(key_s):
                problems.append(
                    f"{where} key contains a character outside the expected pattern"
                )
            problems.extend(_value_problems(item, f"{where}.{key_s}", pem=False))
        return problems
    return [f"{where} has an unsupported type {type(value).__name__}"]


# ---------------------------------------------------------------------------------------------------- answers


def _type_ok(value, t: str) -> bool:
    return {
        "object": isinstance(value, dict),
        "array": isinstance(value, list),
        "string": isinstance(value, str),
        "boolean": isinstance(value, bool),
        "integer": isinstance(value, int) and not isinstance(value, bool),
        "null": value is None,
    }[t]


def validate(value, schema: dict, where: str = "") -> list[str]:
    """The JSON Schema keywords schemas/fleet-install-answers.v1.json uses (type, required, properties,
    additionalProperties false, items, enum, const, pattern, minItems, minLength, uniqueItems, $ref to $defs)."""
    return _validate(value, schema, where or "answers", schema)


def _validate(value, schema, where, root) -> list[str]:
    if "$ref" in schema:
        ref = schema["$ref"]
        if not ref.startswith("#/$defs/"):
            return [f"{where}: unsupported $ref {ref}"]
        schema = root["$defs"][ref.split("/")[-1]]
    errs = []
    types = schema.get("type")
    if types:
        allowed = types if isinstance(types, list) else [types]
        if not any(_type_ok(value, t) for t in allowed):
            return [f"{where}: expected {' or '.join(allowed)}"]
    if "const" in schema and value != schema["const"]:
        errs.append(f"{where}: must be {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        errs.append(f"{where}: must be one of {', '.join(map(str, schema['enum']))}")
    if isinstance(value, str):
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errs.append(f"{where}: {value!r} does not match {schema['pattern']}")
        if len(value) < schema.get("minLength", 0):
            errs.append(f"{where}: must not be empty")
    if isinstance(value, dict):
        for req in schema.get("required", []):
            if req not in value:
                errs.append(f"{where}: missing {req}")
        props = schema.get("properties", {})
        for k, v in value.items():
            if k in props:
                errs.extend(_validate(v, props[k], f"{where}.{k}", root))
            elif schema.get("additionalProperties") is False:
                errs.append(f"{where}: unknown key {k}")
    if isinstance(value, list):
        if len(value) < schema.get("minItems", 0):
            errs.append(f"{where}: needs at least {schema['minItems']} item(s)")
        if schema.get("uniqueItems") and len(
            {json.dumps(v, sort_keys=True) for v in value}
        ) != len(value):
            errs.append(f"{where}: items must be unique")
        if "items" in schema:
            for i, v in enumerate(value):
                errs.extend(_validate(v, schema["items"], f"{where}[{i}]", root))
    return errs


def load_answers(path: str, schema_path: str) -> dict:
    try:
        answers = yamlio.load_file(path)
    except (OSError, yamlio.YamlError) as e:
        raise InputError(f"{path}: {e}") from e
    with open(schema_path, encoding="utf-8") as f:
        schema = json.load(f)
    errs = validate(answers, schema)
    if errs:
        raise InputError(
            f"{path} does not match {schema_path.rsplit('/', 1)[-1]}:\n  "
            + "\n  ".join(errs)
        )
    slugs = [t["slug"] for t in answers.get("tenants", [])]
    dup = sorted({s for s in slugs if slugs.count(s) > 1})
    if dup:
        raise InputError(f"{path}: tenant slug(s) listed twice: {', '.join(dup)}")
    if answers.get("canary") and answers["canary"] not in slugs:
        raise InputError(
            f"{path}: canary {answers['canary']} is not one of the tenants"
        )
    chat = answers.get("chat", {})
    if chat.get("provider") == "teams" and not (chat.get("teams") or {}).get(
        "opsConversationId"
    ):
        raise InputError(
            f"{path}: chat.provider teams needs chat.teams.serviceUrl and chat.teams.opsConversationId"
        )
    return answers


# ---------------------------------------------------------------------------------------------------- pins

PIN_SECTIONS = ("axle", "modules", "images", "packs")


def load_pins(
    path: str,
    acr_login_server: str = "",
    *,
    images_registry: str | None = None,
    charts_registry: str | None = None,
) -> dict:
    """The pins file tools/release/import-release.sh writes. A template-embedded release-pins.yaml carries the
    registry as @ACR@ (the packaging step cannot know the customer's registry); it becomes <acr>/axle (or
    images_registry when split registries such as GCP Artifact Registry are used)."""
    base = (images_registry or f"{acr_login_server}/axle").rstrip("/")
    want = (charts_registry or f"{base}/charts").rstrip("/")
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read().replace("@ACR@", base)
        pins = yamlio.loads(text)
    except (OSError, yamlio.YamlError) as e:
        raise InputError(f"{path}: {e}") from e
    if not isinstance(pins, dict) or not isinstance(pins.get("axle"), dict):
        raise InputError(
            f"{path}: not a pins file (tools/release/import-release.sh output: axle, modules, images, packs)"
        )
    for s in PIN_SECTIONS:
        pins[s] = pins.get(s) or {}
    reg = str(pins["axle"].get("registry") or "")
    if reg != want:
        hint = (
            f"tools/release/import-release.sh --no-axle-suffix --charts-registry {want} <version> {base} --pins {path}"
            if images_registry or charts_registry
            else f"tools/release/import-release.sh <version> {acr_login_server} --pins {path}"
        )
        raise InputError(
            f"{path}: axle.registry is {reg or 'empty'}, but this installation's charts live at {want} "
            f"(run {hint})"
        )
    for name, ref in pins["images"].items():
        if not re.fullmatch(
            r"[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}", str(ref)
        ):
            raise InputError(f"{path}: images.{name} is not a digest reference: {ref}")
    return pins

# publish-runner: hardened non-root GitHub Actions runner for VNet-attached Azure Blob publishing
# (docs/runbooks/azure-publish-runner.md). Keeps content-publisher data-plane only while Azure Storage
# stays defaultAction: Deny. Runs as non-root uid/gid 1001 with no sudo privileges.
#
# Multi-stage build: azure-cli is installed via Microsoft's signed apt repo in az-builder and pruned
# to the modules needed by azure/login, az account clear, and az storage blob sync/upload before
# copying /opt/az into runtime (keeping `resource` avoids `Error loading command module 'resource'`
# stderr noise). This keeps gnupg and the ~20k-line dpkg file list out of the runtime image so the
# SPDX SBOM stays under Rekor's payload limit during cosign attestation.
ARG RUNNER_IMAGE=ghcr.io/actions/actions-runner:2.339.1@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f

FROM ${RUNNER_IMAGE} AS az-builder
USER root
# Fingerprint of the Microsoft Release signing key published at
# packages.microsoft.com/keys/microsoft.asc. azure-cli stays on the version
# apt currently resolves for this Ubuntu 24.04 runner image.
ARG MICROSOFT_APT_KEY_FINGERPRINT=BC528686B50D79E339D3721CEB3E94ADBE1229CF
ARG AZURE_CLI_VERSION=2.94.1-1~noble
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && mkdir -p /etc/apt/keyrings \
 && curl -fsSL https://packages.microsoft.com/keys/microsoft.asc -o /tmp/microsoft.asc \
 && fingerprint="$(gpg --batch --show-keys --with-colons /tmp/microsoft.asc | awk -F: '/^fpr:/ { print $10; exit }')" \
 && test -n "$fingerprint" \
 && test "$fingerprint" = "$MICROSOFT_APT_KEY_FINGERPRINT" \
 && gpg --dearmor -o /etc/apt/keyrings/microsoft.gpg /tmp/microsoft.asc \
 && rm -f /tmp/microsoft.asc \
 && chmod go+r /etc/apt/keyrings/microsoft.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/microsoft.gpg] https://packages.microsoft.com/repos/azure-cli/ $(. /etc/os-release && echo "$VERSION_CODENAME") main" > /etc/apt/sources.list.d/azure-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends "azure-cli=${AZURE_CLI_VERSION}" \
 && rm -rf /var/lib/apt/lists/* \
 && printf '%s\n' \
      'import csv, glob, os, shutil' \
      'site_dirs = sorted(glob.glob("/opt/az/lib/python*/site-packages"))' \
      'assert site_dirs, "expected /opt/az/lib/python*/site-packages"' \
      'keep_cmd_modules = {"cloud", "configure", "profile", "resource", "storage", "util", "__pycache__"}' \
      'keep_mgmt = {' \
      '    "azure_mgmt_core",' \
      '    "azure_mgmt_resource",' \
      '    "azure_mgmt_storage",' \
      '    "azure_mgmt_authorization",' \
      '    "azure_mgmt_monitor",' \
      '    "azure_mgmt_extendedlocation",' \
      '}' \
      'unused_dataplane = [' \
      '    ("azure_ai_", "azure/ai"),' \
      '    ("azure_appconfiguration", "azure/appconfiguration"),' \
      '    ("azure_batch", "azure/batch"),' \
      '    ("azure_cosmos", "azure/cosmos"),' \
      '    ("azure_datalake_store", "azure/datalake"),' \
      '    ("azure_keyvault_", "azure/keyvault"),' \
      '    ("azure_monitor_", "azure/monitor"),' \
      '    ("azure_synapse_", "azure/synapse"),' \
      ']' \
      'for sp in site_dirs:' \
      '    cm_dir = os.path.join(sp, "azure", "cli", "command_modules")' \
      '    if os.path.isdir(cm_dir):' \
      '        for entry in os.listdir(cm_dir):' \
      '            full = os.path.join(cm_dir, entry)' \
      '            if os.path.isdir(full) and entry not in keep_cmd_modules:' \
      '                shutil.rmtree(full, ignore_errors=True)' \
      '    for dist in glob.glob(os.path.join(sp, "azure_mgmt_*.dist-info")):' \
      '        base = os.path.basename(dist).split("-", 1)[0].lower().replace("-", "_")' \
      '        if base in keep_mgmt:' \
      '            continue' \
      '        shutil.rmtree(dist, ignore_errors=True)' \
      '        subpkg = base[len("azure_mgmt_"):]' \
      '        if subpkg:' \
      '            shutil.rmtree(os.path.join(sp, "azure", "mgmt", subpkg), ignore_errors=True)' \
      '    for prefix, mod_rel in unused_dataplane:' \
      '        for dist in glob.glob(os.path.join(sp, f"{prefix}*.dist-info")):' \
      '            shutil.rmtree(dist, ignore_errors=True)' \
      '        shutil.rmtree(os.path.join(sp, mod_rel), ignore_errors=True)' \
      '    for rec in glob.glob(os.path.join(sp, "*.dist-info", "RECORD")):' \
      '        with open(rec, "r", encoding="utf-8", newline="") as f:' \
      '            rows = list(csv.reader(f))' \
      '        kept = [row for row in rows if row and os.path.exists(os.path.normpath(os.path.join(sp, row[0])))]' \
      '        if len(kept) < len(rows):' \
      '            with open(rec, "w", encoding="utf-8", newline="") as f:' \
      '                csv.writer(f, lineterminator="\n").writerows(kept)' \
      'assert any(' \
      '    os.path.isdir(os.path.join(sp, "azure", "cli", "command_modules", "storage"))' \
      '    and os.path.isdir(os.path.join(sp, "azure", "cli", "command_modules", "profile"))' \
      '    for sp in site_dirs' \
      '), "required command modules missing after prune"' \
    | /opt/az/bin/python3 -

FROM ${RUNNER_IMAGE} AS runtime
LABEL org.opencontainers.image.licenses="Apache-2.0"

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl jq \
 && rm -rf /etc/sudoers.d /var/lib/apt/lists/* \
 && apt-get purge -y --auto-remove sudo 2>/dev/null || true

COPY --from=az-builder /opt/az /opt/az
COPY --from=az-builder /usr/bin/az /usr/bin/az

USER 1001:1001

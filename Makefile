# Axle developer entry points. Chart publishing follows docs/runbooks/chart-publishing.md.
# Lint: make lint and make lint-fix. See ci/README.md.
#
#   make lint
#   make lint-fix
#   make push-dev REGISTRY=oci://<region>-docker.pkg.dev/<project>/<repo> FLEET_DIR=../<org>-fleet
#   make push-dev CHARTS="axle-hub axle-spoke" DRY_RUN=1
#
# Every chart in CHARTS is published once as 0.0.0-dev.<UTC timestamp> (a semver
# prerelease and a valid OCI tag; concurrent publishers can never clobber each
# other because no two runs share a version) and a fleet PR pins that exact
# version. Argo only ever follows exact versions.

SHELL := /bin/bash
CHARTS ?= $(notdir $(wildcard charts/*))
DEV_VERSION ?= 0.0.0-dev.$(shell date -u +%Y%m%d%H%M%S)
REGISTRY ?=
FLEET_DIR ?=
DRY_RUN ?= 0

.PHONY: help push-dev test test-charts test-services test-python test-hub-admin-vm test-hub-admin-vm-guest test-oss lint lint-fix lint-tools \
	lint-layering lint-docs lint-yaml lint-shell lint-python lint-node lint-actions lint-terraform

help:
	@sed -n '1,12p' Makefile

push-dev:
	@REGISTRY="$(REGISTRY)" FLEET_DIR="$(FLEET_DIR)" DRY_RUN="$(DRY_RUN)" VERSION="$(DEV_VERSION)" ci/push-dev.sh $(CHARTS)

test-charts:
	@for c in $(CHARTS); do [ -x charts/$$c/tests/run.sh ] && (cd charts/$$c && bash tests/run.sh) || true; done

test-services:
	@for s in control-api sidecar; do (cd services/$$s && npm test); done
	@(cd services/governed-gateway && npm run build >/dev/null && npm test)
	@node --test services/gateway-image/patches/agent-session-concurrency/concurrency.test.mjs

test-python:
	@python3 -m pytest -q services/llm-proxy-hooks/tests
	@(cd tools/modeleval && python3 -m pytest -q)
	@python3 -m unittest discover -s ci -p 'test_dco_check.py'
	@python3 -m unittest discover -s ci -p 'test_license_metadata.py'
	@python3 -m unittest discover -s ci -p 'test_module_licenses.py'
	@python3 -m unittest discover -s .github/scripts -p 'test_cosign_retry.py'
	@python3 -m unittest discover -s modules/open-webui/functions/tests -v

# Aggregate the root test targets. CI jobs still run their own suites.
# test-oss needs gitleaks on PATH (tools/oss/EXPORT.md).
test-oss:
	@bash tools/oss/test_export.sh

test-hub-admin-vm-guest:
	bash tools/hub-admin-vm/tests/test_update_clis.sh

test-hub-admin-vm:
	node --test tools/hub-admin-vm/guest/render-claude-settings.test.mjs
	@if [ "$$(uname -s)" = "Linux" ]; then \
		bash tools/hub-admin-vm/tests/test_update_clis.sh; \
	else \
		echo "Skipping tools/hub-admin-vm/tests/test_update_clis.sh on $$(uname -s) (Linux/GNU guest test; run make test-hub-admin-vm-guest on Linux or with GNU coreutils)."; \
	fi

test: test-oss test-charts test-services test-python test-hub-admin-vm

# One lint entry point. The CI lint job runs the same checks and fails when
# they are not clean (see the lint job in .github/workflows/ci.yml). Tool
# versions are pinned in ci/lint-versions.env. Terraform fmt and validate stay
# in .github/workflows/terraform.yml.
lint-tools:
	@bash ci/lint-tools.sh

lint: lint-tools
	@bash ci/lint.sh

lint-fix: lint-tools
	@bash ci/lint.sh --fix

lint-layering: lint-tools
	@bash ci/lint.sh layering

lint-docs: lint-tools
	@bash ci/lint.sh docs

lint-yaml: lint-tools
	@bash ci/lint.sh yaml

lint-shell: lint-tools
	@bash ci/lint.sh shell

lint-python: lint-tools
	@bash ci/lint.sh python

lint-node: lint-tools
	@bash ci/lint.sh node

lint-actions: lint-tools
	@bash ci/lint.sh actions

lint-terraform: lint-tools
	@bash ci/lint.sh terraform

# Axle Terraform helpers. Run from terraform/.
SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c

TERRAFORM ?= terraform
# ENV names an installation root under gcp/envs/ (none ship in this repository).
ENV       ?=
ENV_DIR   := gcp/envs/$(ENV)
MODULES   := $(sort $(dir $(wildcard gcp/modules/*/versions.tf)))
ROOTS     := $(if $(ENV),$(ENV_DIR)/ $(ENV_DIR)/bootstrap/,)
AZURE_MODULES := $(sort $(dir $(wildcard azure/modules/*/versions.tf)))
AZURE_ROOTS   := azure/envs/_template/ azure/envs/_template/bootstrap/
export TF_PLUGIN_CACHE_DIR ?= $(HOME)/.terraform.d/plugin-cache
export TF_IN_AUTOMATION := 1

.PHONY: help fmt fmt-check validate validate-azure test-azure plan docs lint layering clean

help:
	@echo "targets: fmt fmt-check validate validate-azure test-azure plan [ENV=$(ENV)] docs lint layering clean"

fmt:
	$(TERRAFORM) fmt -recursive

fmt-check:
	$(TERRAFORM) fmt -recursive -check -diff

# init -backend=false: validation never touches remote state or credentials.
validate:
	@mkdir -p "$(TF_PLUGIN_CACHE_DIR)"
	@for d in $(MODULES) $(ROOTS); do \
	  echo "==> $$d"; \
	  (cd "$$d" && $(TERRAFORM) init -backend=false -input=false >/dev/null && $(TERRAFORM) validate && \
	    if compgen -G "tests/*.tftest.hcl" > /dev/null; then $(TERRAFORM) test -no-color; fi); \
	done

# Azure tree (terraform/azure): same init -backend=false + validate, no credentials.
validate-azure:
	@mkdir -p "$(TF_PLUGIN_CACHE_DIR)"
	@for d in $(AZURE_MODULES) $(AZURE_ROOTS); do \
	  echo "==> $$d"; \
	  (cd "$$d" && $(TERRAFORM) init -backend=false -input=false >/dev/null && $(TERRAFORM) validate); \
	done

# Offline plan of both sizing profiles with mocked providers (Terraform >= 1.11).
# The env test runs in a copy without *.tfvars, so a customer terraform.tfvars in this checkout is not loaded.
test-azure:
	TERRAFORM="$(TERRAFORM)" bash tests/test-azure.sh

plan:
	@test -n "$(ENV)" || { echo "set ENV=<name> (a root under gcp/envs/)"; exit 2; }
	cd $(ENV_DIR) && $(TERRAFORM) init -input=false -backend-config=backend.hcl && $(TERRAFORM) plan -input=false -out=plan.tfplan

docs:
	@command -v terraform-docs >/dev/null || { echo "terraform-docs not installed"; exit 1; }
	@for d in $(MODULES) $(if $(ENV),$(ENV_DIR)/,); do terraform-docs -c .terraform-docs.yml "$$d"; done

lint:
	@command -v tflint >/dev/null || { echo "tflint not installed"; exit 1; }
	@for d in $(MODULES) $(ROOTS); do (cd "$$d" && tflint --init >/dev/null 2>&1; tflint); done

# Local mirror of the CI layering gate. The denylist (tenant slugs, tenant
# domains, legacy project IDs) lives outside this tree so the tree itself
# never contains the forbidden strings.
LAYERING_DENYLIST ?= ../ci/layering-denylist.txt
layering:
	@if [ -f "$(LAYERING_DENYLIST)" ]; then \
	  if grep -rIniEf "$(LAYERING_DENYLIST)" --exclude-dir=.terraform . ; then \
	    echo "layering gate: forbidden strings found"; exit 1; \
	  else echo "layering gate: clean"; fi; \
	else echo "layering gate: no denylist at $(LAYERING_DENYLIST); skipped"; fi

clean:
	find . -type d -name .terraform -prune -exec rm -rf {} +
	find gcp/modules -name .terraform.lock.hcl -delete
	find . -name 'plan.tfplan' -delete

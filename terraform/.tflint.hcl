# TFLint for terraform/. fmt and validate stay in .github/workflows/terraform.yml
# (and make -C terraform fmt-check / validate). This file only adds the linter.
# Plugin version is pinned; ci/lint-versions.env is the source of truth and
# ci/test_lint_suite.py checks the two stay together.

config {
  call_module_type = "none"
  force            = false
}

plugin "terraform" {
  enabled = true
  version = "0.17.0"
  source  = "github.com/terraform-linters/tflint-ruleset-terraform"
  preset  = "recommended"
}

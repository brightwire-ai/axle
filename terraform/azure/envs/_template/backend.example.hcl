# Copy to backend.hcl (git-ignored) with the values from `terraform output backend_hcl`
# in ./bootstrap, then: terraform init -backend-config=backend.hcl
subscription_id      = "00000000-0000-0000-0000-000000000000"
tenant_id            = "00000000-0000-0000-0000-000000000000"
resource_group_name  = "rg-ax1-tfstate"
storage_account_name = "sttfax100000000"
container_name       = "tfstate"
key                  = "axle/terraform.tfstate"
use_azuread_auth     = true

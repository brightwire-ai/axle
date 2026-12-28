# Edge entry point. The controllers themselves (ALB controller, NGINX Gateway
# Fabric, cert-manager) are installed by the Argo bootstrap, not by Terraform.
#
# agc: a bring-your-own Application Gateway for Containers (traffic controller),
#      one frontend and the subnet association. The ALB controller identity gets
#      its roles in modules/identities. Gateways use gatewayClassName azure-alb-external
#      and reference this resource by id. WAF (D21, +about 95 USD/month) is a
#      per-customer add-on: azurerm_application_load_balancer_security_policy + a WAF
#      policy, not built here.
# ngf: a static Standard public IP that the NGINX Gateway Fabric LoadBalancer
#      Service claims through the annotations in the ngf_service_annotations output.

resource "azurerm_application_load_balancer" "this" {
  count = var.edge_type == "agc" ? 1 : 0

  name                = "agc-${var.name_prefix}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
}

resource "azurerm_application_load_balancer_frontend" "this" {
  count = var.edge_type == "agc" ? 1 : 0

  name                         = "fe-${var.name_prefix}"
  application_load_balancer_id = azurerm_application_load_balancer.this[0].id
  tags                         = var.tags
}

resource "azurerm_application_load_balancer_subnet_association" "this" {
  count = var.edge_type == "agc" ? 1 : 0

  name                         = "assoc-${var.name_prefix}"
  application_load_balancer_id = azurerm_application_load_balancer.this[0].id
  subnet_id                    = var.agc_subnet_id
  tags                         = var.tags

  lifecycle {
    precondition {
      condition     = var.agc_subnet_id != null
      error_message = "edge_type = agc needs agc_subnet_id."
    }
    precondition {
      condition     = var.agc_subnet_cidr != null
      error_message = "edge_type = agc needs agc_subnet_cidr (the charts admit the edge from it)."
    }
  }
}

resource "azurerm_public_ip" "ngf" {
  count = var.edge_type == "ngf" ? 1 : 0

  name                = "pip-${var.name_prefix}-edge"
  location            = var.location
  resource_group_name = var.resource_group_name
  allocation_method   = "Static"
  sku                 = "Standard"
  zones               = ["1", "2", "3"]
  tags                = var.tags
}

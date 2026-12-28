# modules/edge

Creates the cloud side of the edge; the in-cluster controllers come from the Argo bootstrap.

| `edge_type` | Creates | DNS |
|---|---|---|
| `agc` (standard, PRD D7/D21) | `agc-<prefix>` (Application Gateway for Containers), frontend `fe-<prefix>`, subnet association | wildcard CNAME to the frontend FQDN (`hostname`) |
| `ngf` (small) | static Standard public IP `pip-<prefix>-edge` for the NGINX Gateway Fabric LoadBalancer Service | apex + wildcard A to `public_ip` |

The ALB controller identity (Configuration Manager on the AGC resource group, Network Contributor on the
AGC subnet, Reader on the node resource group) is in `modules/identities`. The AKS control-plane identity
already has Network Contributor on the network resource group, so the NGF Service can claim the IP with
the `ngf_service_annotations` output.

Check before the first `agc` apply: AGC availability in the region and its support for AKS clusters on
Azure CNI Overlay (the cluster uses Overlay); if either is missing, run `edge_type = "ngf"` until it is.

Not here: the AGC WAF SKU (PRD D21 per-customer option: `azurerm_application_load_balancer_security_policy`
plus a WAF policy), cert-manager and its issuer (axle-argocd-bootstrap `edgeControllers`, axle-platform
`edge.certManager`).

Outputs: `edge_type`, `public_ip`, `hostname`, `agc_id`, `agc_frontend_name`, `agc_subnet_cidr` (AGC proxies and
probes come from the delegated subnet: chart `edge.healthCheckCidrs`, spoke `gateway.trustedProxies`),
`ngf_namespace` (NGF control plane; the data plane runs in the Gateway's namespace), `ngf_service_annotations`.
The charts consume them as described in `docs/runbooks/azure-foundation.md` ("Edge on AKS").

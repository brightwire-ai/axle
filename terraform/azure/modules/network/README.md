# modules/network

Creates the VNet the cluster and every PaaS dependency share.

- VNet `vnet-<prefix>` (default `10.40.0.0/16`). Subnets: `nodes`, `postgres` (delegated to
  `Microsoft.DBforPostgreSQL/flexibleServers`), `mysql` (delegated to `Microsoft.DBforMySQL/flexibleServers`,
  optional), `private-endpoints`, `agc` (delegated to `Microsoft.ServiceNetworking/trafficControllers`, only
  when the edge is Application Gateway for Containers). No pods subnet: AKS uses Azure CNI Overlay.
- NSG `nsg-<prefix>-nodes` on the nodes subnet; `edge_inbound_open` adds an allow rule for TCP 80/443 from
  Internet (NGINX Gateway Fabric behind the Standard Load Balancer).
- Egress: NAT Gateway + static IP when `nat_gateway_enabled` (standard), otherwise one static outbound IP
  for the AKS load balancer (small). Both give a known egress address (`egress_public_ip`).
- Private DNS zones from `private_dns_zones` (keys `postgres`, `mysql`, `vault`, `blob`, `acr`,
  `cognitiveservices`, `openai`, `aiservices`), each linked to the VNet. Postgres and MySQL always need
  theirs (VNet-integrated servers); the others only when private endpoints are on.

Inputs that matter: `address_space` and `subnet_cidrs` (avoid ranges the customer peers with),
`nat_gateway_enabled`, `agc_subnet_enabled`, `node_service_endpoints` (used by the small profile so
Key Vault, Storage and Foundry firewalls can allow the nodes subnet).

Outputs: `vnet_id`, `subnet_ids`, `egress_public_ip`, `lb_outbound_ip_ids`, `nat_gateway_id`,
`private_dns_zone_ids` (only after the VNet links exist).

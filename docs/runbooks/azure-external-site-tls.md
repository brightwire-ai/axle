# External site TLS before Azure DNS cutover

Keep public A/CNAME records at the source until the Azure listener certificate is Ready and TLS works
against the Azure edge with curl --resolve. Use DNS-01 for the customer's external zone rather than
HTTP-01, which requires traffic to point at Azure first.

## Cloudflare solver and credentials

Set fleet install answers (no token values):

```yaml
acme:
  email: ops@example.org
  cloudflare:
    dnsZones: [example.org]
  siteCustomDomains: [example.org, www.example.org]
```

The generator renders a selected Cloudflare DNS-01 solver alongside Azure DNS for the delegated platform
zone and the HTTP-01 fallback. The root Application manages bootstrap/external-site-tls-credential.yaml,
which declares the cert-manager-cloudflare ExternalSecret in cert-manager. The hub AppProject deliberately
excludes that namespace; do not put this resource in hub platformSecrets.secrets or widen its destinations. It
adds that namespace to the platform store's allowlist, and enables Pulse secret provisioning for
platform--cert-manager--* only. The cert-manager controller must use cert-manager as its cluster resource
namespace; installations overriding that namespace must also override the ExternalSecret namespace and
platformSecrets.extraNamespaces. The cert-manager chart must have HTTPS egress to api.cloudflare.com
and DNS egress to resolve the authoritative zone.

Use a separate token with Zone:DNS:Edit and Zone:Zone:Read, scoped only to the customer's external zone.
Store it in the platform Key Vault as platform--cert-manager--CLOUDFLARE-API-TOKEN (logical name
platform--cert-manager--CLOUDFLARE_API_TOKEN); never reuse a spoke agent's integration token. The
solver reads only the Kubernetes Secret reference, not a token in fleet values. Pulse value entry
requires the existing secret to be marked as a human placeholder; do not relabel or recreate an
existing secret blindly. Check its metadata and retain its current versions first.

Set the site's site.prod.domains and site.prod.canonical in the spoke module values to match the edge
listeners. The route must attach to the correct Gateway and use every custom hostname. A certificate
alone is not a working site. Keep the default tenant hostname serving during the pre-cutover test.

## Existing ACME CNAME and renewals

Inspect _acme-challenge records first. An existing GCP Certificate Manager authorization CNAME can
redirect cert-manager's DNS self-check to the GCP authorization target. Cloudflare may accept a TXT
alongside the CNAME and serve it for TXT queries; that alone does not prove cert-manager will validate
it. The deployed cert-manager v1.21.2 follows CNAMEs before checking TXT propagation, independently of
whether the solver presented a TXT successfully. Check both TXT and CNAME queries from the cluster.
Do not remove the source authorization CNAME automatically. Record its name,
target and TTL and get the source owner's approval for a bounded validation window. Confirm the source
certificate remains valid through rollback and soak before temporarily removing that authorization
CNAME. Restore the exact record after issuance; confirm no pending Azure TXT remains first. This
changes validation DNS only; A, www CNAME, MX, SPF and verification TXT records stay unchanged.

Restoring the GCP CNAME can redirect future direct Cloudflare DNS-01 renewal self-checks for that name. Schedule a renewal
checkpoint before the Azure certificate's renewalTime: after the authorized source retirement, remove
the obsolete GCP authorization CNAME permanently; if source retirement is delayed, repeat the approved
validation window before renewal. Neither source retirement nor validation record deletion is implied
by deploying this chart. A permanently delegated validation name needs a separate DNS design using a
solver for that target zone; setting cnameStrategy without the target-zone credential is insufficient.

For Tenant A U17b, the source certificate was valid until 2026-12-21 when inspected on 2026-11-01. Recheck
that date before each change. The GCP authorization CNAME must be restored for rollback, and a renewal
checkpoint must be recorded before the issued Azure certificate's renewalTime. Do not treat first
issuance as permanently solved renewal coexistence.

## Acceptance before the traffic switch

1. ExternalSecret Ready in cert-manager, ClusterIssuer Ready, and both exact-name Certificates Ready.
2. Gateway listeners Accepted and Programmed, HTTPRoutes Accepted and ResolvedRefs.
3. curl --resolve www.example.org:443:<azure-edge-ip> https://www.example.org/ succeeds without --insecure;
   repeat for apex (expected canonical redirect). Confirm business content, not just HTTP 200.
4. Repeat ordinary requests through current source DNS to verify rollback remains viable.
5. Record UTC timings, certificate notAfter/renewalTime and source-owner approval on the rehearsal card.
   The production switch still requires the runbook's Teams round-trip and human go gates.

Live Tenant A validation on 2026-11-01: www issued successfully while the apex remained pending with the
GCP authorization CNAME intact, even after both authoritative servers served the expected TXT. The
controller and in-cluster CNAME lookup still followed the GCP target. The source owner must approve
the bounded CNAME removal and restoration; presentation success alone is not the certificate gate.

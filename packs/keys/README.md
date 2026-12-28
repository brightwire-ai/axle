# Signing keys (public halves only)

| File | Key | Use |
|---|---|---|
| `cosign.pub` | Cloud KMS `axle/cosign` (EC_SIGN_P256_SHA256), version 1 | Verifies `pack.sig` (a cosign `sign-blob` signature over `pack.yaml`) and the pack/gateway image signatures |

The private key never leaves KMS; only the Cloud Build service account may
sign. Verifiers need no IAM: the spoke chart mounts this PEM
(`pack.verify.signature.publicKey`) and `verify-pack` checks `pack.sig` with
`crypto.verify` (ECDSA P-256 / SHA-256, DER signature, base64 encoded, which
is what `cosign sign-blob --key gcpkms://...` emits).

Rotation: add the new version's PEM here as `cosign-v<N>.pub`, ship packs
signed with it, switch the fleet's `publicKey`, then retire the old file.

Fetched with:

```
gcloud kms keys versions get-public-key 1 --key cosign --keyring axle --location us-central1
```

# Release verification keys

`brightwire-release.pub` is the public half of the KMS key that signs every Axle release artifact: service
images, charts and the release manifest, in Artifact Registry and in the distribution registry (repository
variable `AXLE_COSIGN_KEY`, plan unit A6). Customers verify imports with it
(`tools/release/import-release.sh`), and an Azure fleet template ships a copy.

It is a public key, so it is safe to commit. It changes only when the signing key version rotates.

Refresh it from the key version the publish workflows sign with (needs `cloudkms.cryptoKeyVersions.viewPublicKey`
on that key):

```bash
cosign public-key --key "$(gh variable get AXLE_COSIGN_KEY --repo brightwire-ai/axle)" > keys/brightwire-release.pub
```

Then check it against a published image before committing:

```bash
cosign verify --key keys/brightwire-release.pub <registry>/<image>@sha256:<digest> > /dev/null && echo ok
```

After a rotation, keep the old key next to the new one (`brightwire-release-<n>.pub`) until no fleet pins an
artifact signed with it.

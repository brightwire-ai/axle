#!/usr/bin/env bash
# Sign a pack manifest: writes <pack-dir>/pack.sig, a cosign sign-blob signature
# over <pack-dir>/pack.yaml made with the KMS key, then verifies it two ways:
# with cosign and the committed public key, and with the same node crypto check
# the spoke chart's verify-pack init container runs (tools/verify-sig.js).
#
#   tools/sign-pack.sh <pack-dir> gcpkms://projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k> [keys/cosign.pub]
#
# Requires cosign on PATH (COSIGN=/path overrides) and signing rights on the key
# (Cloud Build's service account has them; humans do not). Verification needs
# no IAM: the public key is committed under keys/.
set -euo pipefail
pack_dir="${1:?usage: sign-pack.sh <pack-dir> <kms-key-uri> [public-key.pem]}"
key="${2:?usage: sign-pack.sh <pack-dir> <kms-key-uri> [public-key.pem]}"
pub="${3:-$(dirname "$0")/../keys/cosign.pub}"
COSIGN="${COSIGN:-cosign}"
manifest="$pack_dir/pack.yaml"
sig="$pack_dir/pack.sig"
[ -f "$manifest" ] || { echo "missing $manifest" >&2; exit 1; }
[ -f "$pub" ] || { echo "missing public key $pub" >&2; exit 1; }

"$(dirname "$0")/build-pack.sh" --check "$pack_dir"
rm -f "$sig"
"$COSIGN" sign-blob --yes --key "$key" --output-signature "$sig" "$manifest" >/dev/null
"$COSIGN" verify-blob --key "$pub" --signature "$sig" "$manifest" >/dev/null
if command -v node >/dev/null 2>&1; then
  node "$(dirname "$0")/verify-sig.js" "$pub" "$sig" "$manifest"
fi
chmod 0444 "$sig"
echo "signed $manifest -> $sig ($(wc -c <"$sig") bytes, base64 DER ECDSA over sha256)"

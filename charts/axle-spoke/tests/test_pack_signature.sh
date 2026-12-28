#!/usr/bin/env bash
# Pack signature verification (S3): inline public key renders a ConfigMap and a
# node crypto check in verify-pack; enabling without a key source fails the render.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
pem='-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMGO9pPiPS8UDVpdEL92DtUb8pVnc
A819A61MnukaNKnlPtgtfToxLgxmYXr+onpuRQcne+Sy/4TqUCxTXTfO+g==
-----END PUBLIC KEY-----'
vals=$(mktemp); printf 'pack:\n  verify:\n    signature:\n      enabled: true\n      publicKey: |\n%s\n' "$(printf '%s\n' "$pem" | sed 's/^/        /')" > "$vals"

render -f "$vals" > "$out"
assert_grep 'name: pack-signing-key' "$out" "signing key ConfigMap"
assert_grep 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMGO9pPiPS8UDVpdEL92DtUb8pVnc' "$out" "PEM body rendered"
assert_grep 'mountPath: /axle/keys' "$out" "key mounted into verify-pack"
assert_grep 'crypto.verify|createPublicKey' "$out" "node verification present"
assert_grep 'test -s pack.sig' "$out" "pack.sig required"
assert_not_grep 'cosign verify-blob' "$out" "no cosign path with inline key"
assert_not_grep 'signature verification disabled' "$out" "no disabled warning"

render > "$out"
assert_not_grep 'pack-signing-key' "$out" "no key ConfigMap by default"
assert_grep 'signature verification disabled' "$out" "disabled warning by default"

if render --set pack.verify.signature.enabled=true > "$out" 2>/dev/null; then fail "enabled without a key source must not render"; fi
render --set pack.verify.signature.enabled=true --set pack.verify.signature.publicKeyRef=gcpkms://projects/p/locations/l/keyRings/r/cryptoKeys/k > "$out"
assert_grep 'cosign verify-blob --key' "$out" "cosign path with publicKeyRef"
assert_not_grep 'pack-signing-key' "$out" "no ConfigMap with publicKeyRef"
pass

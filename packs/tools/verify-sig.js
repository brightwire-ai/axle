#!/usr/bin/env node
import { createPublicKey, verify } from 'node:crypto';
// Verify a cosign sign-blob signature over a file with a public key PEM and
// nothing but node's crypto. This is the check charts/axle-spoke's verify-pack
// init container runs (no cosign in the gateway image, no IAM in the pod).
//
//   node tools/verify-sig.js <public-key.pem> <pack.sig> <pack.yaml>
//
// cosign sign-blob --key gcpkms://... (EC_SIGN_P256_SHA256) writes the raw
// ECDSA signature DER-encoded and base64'd; crypto.verify with an SPKI PEM
// checks exactly that (sha256, dsaEncoding der).
import { readFileSync } from 'node:fs';

const [pubPath, sigPath, filePath] = process.argv.slice(2);
if (!pubPath || !sigPath || !filePath) {
  console.error('usage: verify-sig.js <public-key.pem> <signature> <file>');
  process.exit(2);
}
const key = createPublicKey(readFileSync(pubPath, 'utf8'));
if (key.asymmetricKeyType !== 'ec') {
  console.error(`unexpected key type ${key.asymmetricKeyType}; expected ec (P-256)`);
  process.exit(2);
}
const sig = Buffer.from(readFileSync(sigPath, 'utf8').trim(), 'base64');
const ok = verify('sha256', readFileSync(filePath), { key, dsaEncoding: 'der' }, sig);
if (!ok) {
  console.error(`signature verification FAILED for ${filePath}`);
  process.exit(1);
}
console.log(`signature ok: ${filePath} signed by key ${pubPath}`);

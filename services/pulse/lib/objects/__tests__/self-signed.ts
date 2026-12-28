/**
 * Throwaway self-signed TLS certificate for the fake Blob endpoint, minted in-process: the Azure SDK sends bearer
 * tokens over https only, the CI test image has no openssl CLI, and a committed key would trip the secret scan.
 * A minimal X.509 v1 certificate (CN=127.0.0.1, P-256, ecdsa-with-SHA256) in DER, built by hand.
 */
import { generateKeyPairSync, sign } from 'node:crypto';

const len = (n: number) =>
  n < 0x80
    ? Buffer.from([n])
    : n < 0x100
      ? Buffer.from([0x81, n])
      : Buffer.from([0x82, n >> 8, n & 0xff]);
const tlv = (tag: number, body: Buffer) =>
  Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const ECDSA_SHA256 = seq(Buffer.from('06082a8648ce3d040302', 'hex'));
const name = (cn: string) =>
  seq(tlv(0x31, seq(Buffer.from('0603550403', 'hex'), tlv(0x0c, Buffer.from(cn)))));

export function selfSigned(cn = '127.0.0.1'): { key: string; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const validity = seq(
    tlv(0x17, Buffer.from('250101000000Z')),
    tlv(0x17, Buffer.from('491231235959Z')),
  );
  const tbs = seq(
    tlv(0x02, Buffer.from([1])),
    ECDSA_SHA256,
    name(cn),
    validity,
    name(cn),
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const signature = sign('sha256', tbs, privateKey);
  const der = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const cert = `-----BEGIN CERTIFICATE-----\n${
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    der
      .toString('base64')
      .match(/.{1,64}/g)!
      .join('\n')
  }\n-----END CERTIFICATE-----\n`;
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert };
}

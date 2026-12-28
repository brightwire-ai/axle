// Tenant Google identity for the sidecar without an SDK. Two paths:
//   1. external_account credential configuration (GOOGLE_APPLICATION_CREDENTIALS
//      rendered by the chart): projected KSA token -> STS token exchange ->
//      iamcredentials generateAccessToken for the tenant GSA. This is the only
//      route in a spoke pod: the network policy has no rule for the metadata
//      server, so the gateway container cannot obtain this identity.
//   2. GKE metadata server (dev / non-spoke deployments).
// Cloud Storage calls (the backup's resumable upload) moved to objects/objects.js (plan unit A3).

import { readFileSync } from 'node:fs';

const STS_URL = 'https://sts.googleapis.com/v1/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

export class GcpIdentity {
  constructor({ credentialsPath, fetchImpl = fetch }) {
    this.credentialsPath = credentialsPath;
    this.fetch = fetchImpl;
    this.cached = null;
    this.cred = credentialsPath ? JSON.parse(readFileSync(credentialsPath, 'utf8')) : null;
  }

  describe() {
    if (!this.cred) return { mode: 'metadata' };
    return {
      mode: 'external_account',
      audience: this.cred.audience,
      impersonates: this.cred.service_account_impersonation_url
        ? this.cred.service_account_impersonation_url
            .replace(/^.*serviceAccounts\//, '')
            .replace(/:generateAccessToken$/, '')
        : null,
    };
  }

  async accessToken() {
    if (this.cached && this.cached.exp - 60_000 > Date.now()) return this.cached.token;
    const t = this.cred ? await this.viaExternalAccount() : await this.viaMetadata();
    this.cached = t;
    return t.token;
  }

  async viaMetadata() {
    const res = await this.fetch(
      'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'metadata-flavor': 'Google' } },
    );
    if (!res.ok) throw new Error(`metadata token: ${res.status}`);
    const b = await res.json();
    return { token: b.access_token, exp: Date.now() + b.expires_in * 1000 };
  }

  async viaExternalAccount() {
    const c = this.cred;
    const subject = readFileSync(c.credential_source.file, 'utf8').trim();
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      audience: c.audience,
      scope: SCOPE,
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      subject_token_type: c.subject_token_type || 'urn:ietf:params:oauth:token-type:jwt',
      subject_token: subject,
    });
    const sts = await this.fetch(c.token_url || STS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!sts.ok) throw new Error(`sts exchange: ${sts.status} ${(await sts.text()).slice(0, 200)}`);
    const fed = await sts.json();
    if (!c.service_account_impersonation_url)
      return { token: fed.access_token, exp: Date.now() + (fed.expires_in || 3600) * 1000 };
    const imp = await this.fetch(c.service_account_impersonation_url, {
      method: 'POST',
      headers: { authorization: `Bearer ${fed.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: [SCOPE], lifetime: '3600s' }),
    });
    if (!imp.ok)
      throw new Error(`impersonation: ${imp.status} ${(await imp.text()).slice(0, 200)}`);
    const b = await imp.json();
    return { token: b.accessToken, exp: Date.parse(b.expireTime) };
  }
}

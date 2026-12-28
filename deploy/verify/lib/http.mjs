import { randomBytes } from 'node:crypto';
import { fail, mutationsAllowed, note, pass, skip } from './outcome.mjs';
import { excerpt, safeUrl } from './redact.mjs';

export function probeNonce() {
  return randomBytes(8).toString('hex');
}

export async function request(ctx, url, opts) {
  try {
    const res = await ctx.fetch(url, opts);
    return {
      ok: true,
      status: Number(res?.status) || 0,
      body: String(res?.body ?? ''),
      location: String(res?.location ?? ''),
    };
  } catch (err) {
    return { ok: false, error: excerpt(err?.message || err, ctx.env) || 'request failed' };
  }
}

// Send a nonce and require the read side to show it. No request is made when
// the mutation flag is off, so a configured URL cannot fire by accident.
export async function httpRoundTrip(ctx, { sendUrl, readUrl, token, label }) {
  if (!mutationsAllowed(ctx.env)) return skip('AXLE_VERIFY_ALLOW_MUTATIONS is not set');
  const probe = probeNonce();
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const sent = await request(ctx, sendUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ probe, text: 'axle-deploy-verify' }),
    redirect: 'manual',
    timeoutMs: 15000,
  });
  if (!sent.ok) return fail(`${label} send failed: ${sent.error}`);
  if (sent.status < 200 || sent.status >= 300) {
    return fail(`${label} send returned ${sent.status}`, [
      note(excerpt(sent.body, ctx.env) || `HTTP ${sent.status}`),
    ]);
  }
  const read = await request(ctx, readUrl, {
    method: 'GET',
    headers,
    redirect: 'manual',
    timeoutMs: 15000,
  });
  if (!read.ok) return fail(`${label} read failed: ${read.error}`);
  if (read.status < 200 || read.status >= 300) return fail(`${label} read returned ${read.status}`);
  if (!read.body.includes(probe)) return fail(`${label} read did not contain the probe`);
  const evidence = [note(`${label} round-trip ok (${sent.status}, then ${read.status})`)];
  const where = safeUrl(sendUrl);
  if (where) evidence.push(note(where));
  return pass(evidence);
}

export function bothOrNeither(sendUrl, readUrl) {
  const send = Boolean(sendUrl);
  const read = Boolean(readUrl);
  if (send && read) return 'ready';
  if (send || read) return 'partial';
  return 'absent';
}

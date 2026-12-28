import { request } from '../lib/http.mjs';
import { fail, note, pass, skip } from '../lib/outcome.mjs';
import { excerpt } from '../lib/redact.mjs';

export const id = 'sso-login';

const LOGIN =
  /login|sign-in|signin|oauth|openid|keycloak|microsoftonline|accounts\.google|okta|entra|realms\//;

function hostOf(location) {
  try {
    const url = new URL(location);
    return url.password ? '' : url.host;
  } catch {
    return '';
  }
}

export async function run(ctx) {
  const userinfo = ctx.env.AXLE_SSO_USERINFO_URL || '';
  const token = ctx.env.AXLE_SSO_TOKEN || '';
  const page = ctx.env.AXLE_SSO_URL || '';
  if (userinfo && token) return userInfo(ctx, userinfo, token);
  if (!page) {
    if (token) return skip('AXLE_SSO_USERINFO_URL is not set');
    return skip('AXLE_SSO_URL is not set');
  }
  const res = await request(ctx, page, { method: 'GET', redirect: 'manual', timeoutMs: 15000 });
  if (!res.ok) return fail(`SSO request failed: ${res.error}`);
  const blob = `${res.location}\n${res.body}`.toLowerCase();
  const redirect = res.status >= 300 && res.status < 400;
  const host = hostOf(res.location);
  if ((res.status === 200 || redirect) && LOGIN.test(blob)) {
    const where = host ? `host ${host}` : 'login response';
    return pass([note(`SSO ${where} returned ${res.status}`)]);
  }
  return fail(`SSO response ${res.status} did not look like a login`, [
    note(excerpt(res.body, ctx.env) || `HTTP ${res.status}`),
  ]);
}

async function userInfo(ctx, userinfo, token) {
  const res = await request(ctx, userinfo, {
    method: 'GET',
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    redirect: 'manual',
    timeoutMs: 15000,
  });
  if (!res.ok) return fail(`SSO userinfo failed: ${res.error}`);
  if (res.status !== 200) return fail(`SSO userinfo returned ${res.status}`);
  let body;
  try {
    body = JSON.parse(res.body);
  } catch {
    return fail('SSO userinfo did not return JSON');
  }
  const claim = ['sub', 'id', 'preferred_username', 'email', 'name'].find(
    (key) => body && typeof body === 'object' && body[key],
  );
  if (!claim) return fail('SSO userinfo returned no subject claim');
  return pass([
    note(`SSO userinfo returned 200 with a ${claim === 'name' ? 'name' : 'subject'} claim`),
  ]);
}

export default { id, run };

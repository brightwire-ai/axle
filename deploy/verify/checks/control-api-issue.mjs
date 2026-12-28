import { request } from '../lib/http.mjs';
import { fail, link, mutationsAllowed, note, pass, skip } from '../lib/outcome.mjs';
import { safeUrl } from '../lib/redact.mjs';

export const id = 'control-api-issue';

function apiUrl(base, suffix) {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/$/, '')}${suffix}`;
  url.search = '';
  url.hash = '';
  url.username = '';
  url.password = '';
  return url.toString();
}

function issueOf(payload) {
  const body =
    payload && typeof payload === 'object' && payload.body && typeof payload.body === 'object'
      ? payload.body
      : payload;
  const number = Number(body?.number);
  const html =
    typeof body?.url === 'string'
      ? body.url
      : typeof body?.html_url === 'string'
        ? body.html_url
        : '';
  const clean = safeUrl(html);
  if (!Number.isInteger(number) || number < 1 || !clean.startsWith('https://')) return null;
  return { number, html: clean };
}

export async function run(ctx) {
  const base = ctx.env.AXLE_CONTROL_API_URL || '';
  const token = ctx.env.AXLE_CONTROL_API_TOKEN || '';
  if (!base || !token) return skip('AXLE_CONTROL_API_URL or AXLE_CONTROL_API_TOKEN is not set');
  if (!mutationsAllowed(ctx.env)) return skip('AXLE_VERIFY_ALLOW_MUTATIONS is not set');
  let origin;
  try {
    origin = new URL(base);
  } catch {
    return fail('AXLE_CONTROL_API_URL is not a URL');
  }
  if (origin.protocol !== 'https:' && origin.protocol !== 'http:')
    return fail('AXLE_CONTROL_API_URL is not an http(s) URL');
  const repo = ctx.env.AXLE_CONTROL_API_REPO || 'axle';
  if (!/^[A-Za-z0-9_.-]+$/.test(repo))
    return fail('AXLE_CONTROL_API_REPO is not a repository name');
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${token}`,
  };
  const created = await request(ctx, apiUrl(base, `/api/repos/${repo}/issues`), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'deploy-verify probe',
      body: 'Automated install verification probe. Safe to close.',
    }),
    redirect: 'manual',
    timeoutMs: 20000,
  });
  if (!created.ok) return fail(`Control API issue create failed: ${created.error}`);
  if (created.status !== 201 && created.status !== 200)
    return fail(`Control API issue create returned ${created.status}`);
  let parsed;
  try {
    parsed = JSON.parse(created.body);
  } catch {
    return fail('Control API issue create did not return JSON');
  }
  const issue = issueOf(parsed);
  if (!issue) return fail('Control API issue create returned no issue number');
  const commented = await request(
    ctx,
    apiUrl(base, `/api/repos/${repo}/issues/${issue.number}/comments`),
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ body: 'deploy-verify probe comment' }),
      redirect: 'manual',
      timeoutMs: 20000,
    },
  );
  if (!commented.ok)
    return fail(`Control API comment failed: ${commented.error}`, [link(issue.html)]);
  if (commented.status !== 201 && commented.status !== 200) {
    return fail(`Control API comment returned ${commented.status}`, [link(issue.html)]);
  }
  return pass([
    link(issue.html),
    note(`issue ${issue.number} filed and commented; this check does not close it`),
  ]);
}

export default { id, run };

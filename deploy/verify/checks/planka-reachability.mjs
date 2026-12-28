import { request } from '../lib/http.mjs';
import { fail, note, pass, skip } from '../lib/outcome.mjs';
import { safeUrl } from '../lib/redact.mjs';

export const id = 'planka-reachability';

function join(base, suffix) {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/$/, '')}${suffix}`;
  url.search = '';
  url.hash = '';
  url.username = '';
  url.password = '';
  return url.toString();
}

export async function run(ctx) {
  const base = ctx.env.AXLE_PLANKA_URL || '';
  if (!base) return skip('AXLE_PLANKA_URL is not set');
  let bootstrapUrl;
  let rootUrl;
  try {
    bootstrapUrl = join(base, '/api/bootstrap');
    rootUrl = join(base, '/');
  } catch {
    return fail('AXLE_PLANKA_URL is not a URL');
  }
  let res = await request(ctx, bootstrapUrl, {
    method: 'GET',
    redirect: 'manual',
    timeoutMs: 15000,
  });
  if (!res.ok) return fail(`Planka request failed: ${res.error}`);
  if (res.status === 404) {
    res = await request(ctx, rootUrl, { method: 'GET', redirect: 'manual', timeoutMs: 15000 });
    if (!res.ok) return fail(`Planka request failed: ${res.error}`);
  }
  if (res.status < 200 || res.status >= 300) return fail(`Planka returned ${res.status}`);
  const where = safeUrl(base);
  const token = ctx.env.AXLE_PLANKA_TOKEN || '';
  if (!token) {
    return skip('Planka answered but AXLE_PLANKA_TOKEN is not set, so the board was not read', [
      note(where || 'Planka bootstrap returned 2xx'),
    ]);
  }
  const projects = await request(ctx, join(base, '/api/projects'), {
    method: 'GET',
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    redirect: 'manual',
    timeoutMs: 15000,
  });
  if (!projects.ok) return fail(`Planka projects failed: ${projects.error}`);
  if (projects.status < 200 || projects.status >= 300)
    return fail(`Planka projects returned ${projects.status}`);
  return pass([
    note(`Planka board list returned ${projects.status}${where ? ` at ${where}` : ''}`),
  ]);
}

export default { id, run };

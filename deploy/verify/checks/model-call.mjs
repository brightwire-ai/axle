import { request } from '../lib/http.mjs';
import { fail, mutationsAllowed, note, pass, skip } from '../lib/outcome.mjs';

export const id = 'model-call';

const MODEL_NAME = /^[A-Za-z0-9_.:-]{1,80}$/;

function completionsUrl(base) {
  const url = new URL(base);
  const path = url.pathname.replace(/\/$/, '');
  if (path.endsWith('/chat/completions')) url.pathname = path;
  else if (path.endsWith('/v1')) url.pathname = `${path}/chat/completions`;
  else url.pathname = `${path}/v1/chat/completions`;
  url.search = '';
  url.hash = '';
  url.username = '';
  url.password = '';
  return url.toString();
}

export async function run(ctx) {
  const base = ctx.env.AXLE_MODEL_URL || '';
  const key = ctx.env.AXLE_MODEL_KEY || '';
  if (!base || !key) return skip('AXLE_MODEL_URL or AXLE_MODEL_KEY is not set');
  if (!mutationsAllowed(ctx.env)) return skip('AXLE_VERIFY_ALLOW_MUTATIONS is not set');
  const model = ctx.env.AXLE_MODEL_NAME || 'default';
  if (!MODEL_NAME.test(model)) return fail('AXLE_MODEL_NAME is not a model id');
  let url;
  try {
    url = completionsUrl(base);
  } catch {
    return fail('AXLE_MODEL_URL is not a URL');
  }
  const res = await request(ctx, url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply with the single word pong.' }],
      max_tokens: 16,
    }),
    redirect: 'manual',
    timeoutMs: 30000,
  });
  if (!res.ok) return fail(`model call failed: ${res.error}`);
  if (res.status !== 200) return fail(`model call returned ${res.status}`);
  let body;
  try {
    body = JSON.parse(res.body);
  } catch {
    return fail('model call did not return JSON');
  }
  const content = body?.choices?.[0]?.message?.content ?? body?.choices?.[0]?.text ?? '';
  if (String(content).toLowerCase().includes('pong'))
    return pass([note(`completion ok, model ${model}`)]);
  return fail('completion did not contain pong', [note(`HTTP 200, model ${model}`)]);
}

export default { id, run };

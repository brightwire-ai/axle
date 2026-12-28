// Local CLI probes. Tokens stay in the CLI's own login; nothing here puts a secret on argv.

export async function runCmd(exec, bin, args) {
  try {
    const res = await exec(bin, args);
    return {
      missing: res?.missing === true,
      code: Number.isInteger(res?.code) ? res.code : 1,
      stdout: String(res?.stdout ?? ''),
      stderr: String(res?.stderr ?? ''),
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { missing: true, code: 127, stdout: '', stderr: '' };
    return {
      missing: false,
      code: 1,
      stdout: '',
      stderr: String(err?.message || 'command failed'),
    };
  }
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function azureLogin(exec) {
  const res = await runCmd(exec, 'az', [
    'account',
    'show',
    '--query',
    '{state:state,name:name}',
    '-o',
    'json',
  ]);
  if (res.missing) return { ok: false, skip: 'az is not on PATH' };
  if (res.code !== 0) return { ok: false, skip: 'az is not logged in' };
  const account = parseJson(res.stdout);
  if (!account || typeof account !== 'object')
    return { ok: false, skip: 'az account show did not return JSON' };
  return { ok: true, account };
}

export async function gcloudLogin(exec) {
  const res = await runCmd(exec, 'gcloud', [
    'auth',
    'list',
    '--filter=status:ACTIVE',
    '--format=value(account)',
  ]);
  if (res.missing) return { ok: false, skip: 'gcloud is not on PATH' };
  if (res.code !== 0 || !res.stdout.trim()) return { ok: false, skip: 'gcloud is not logged in' };
  return { ok: true };
}

export async function kubectlContext(exec) {
  const res = await runCmd(exec, 'kubectl', ['config', 'current-context']);
  if (res.missing) return { ok: false, skip: 'kubectl is not on PATH' };
  if (res.code !== 0 || !res.stdout.trim())
    return { ok: false, skip: 'kubectl has no current context' };
  return { ok: true, context: res.stdout.trim().slice(0, 200) };
}

export function notFound(res) {
  return /NotFound|not found|was not found/i.test(`${res.stderr}\n${res.stdout}`);
}

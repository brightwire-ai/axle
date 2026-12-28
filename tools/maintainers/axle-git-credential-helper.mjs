#!/usr/bin/env node
// Fail-closed, zero-dependency Git credential helper for local CLI coding agents (#2328, #2285).
// Mints a short-lived, repo-scoped GitHub App installation token via the Axle Control API
// (`POST /api/hub/agent-git/token`) using the CLI's dedicated Keycloak service account — never a PAT
// and never the owner's GitHub account. Refuses locally before any network call if the active branch
// does not start with `agent/<tool>/`. Tokens are never written to disk (`store`/`erase` are no-ops).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SAFE_TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/;

export function sanitizeSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

export function validateLocalAgentBranch(tool, branch) {
  const cleanTool = String(tool ?? '').trim();
  if (!SAFE_TOOL_RE.test(cleanTool)) {
    throw new Error(`invalid AXLE_AGENT_TOOL: ${cleanTool || '<empty>'}`);
  }
  const prefix = `agent/${cleanTool}/`;
  const raw = String(branch ?? '').trim();
  if (!raw) throw new Error('active git branch could not be determined (detached HEAD is refused)');
  if (!raw.startsWith(prefix)) {
    throw new Error(`refusing push on branch ${raw}: branch must start with ${prefix}`);
  }
  const rest = raw.slice(prefix.length);
  if (!rest || !SAFE_BRANCH_SEGMENT_RE.test(rest)) {
    throw new Error(`invalid branch suffix after ${prefix}: ${raw}`);
  }
  if (
    raw.includes('..') ||
    raw.includes('//') ||
    raw.includes('/.') ||
    raw.includes('@{') ||
    raw.endsWith('/') ||
    raw.endsWith('.') ||
    raw.endsWith('.lock') ||
    raw.startsWith('refs/')
  ) {
    throw new Error(`branch ${raw} contains forbidden git ref syntax`);
  }
  return raw;
}

export function parseGitCredentialInput(stdinText) {
  const out = {};
  for (const line of String(stdinText ?? '').split(/\r?\n/)) {
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

export function inferRepoFromPathOrRemote(credPath = '', remoteUrl = '') {
  const fromPath = String(credPath || '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\.git$/i, '');
  if (REPO_FULL_NAME_RE.test(fromPath)) return fromPath;

  const remote = String(remoteUrl || '').trim();
  if (remote) {
    const httpsMatch =
      /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(remote);
    if (httpsMatch) return httpsMatch[1];
    const sshMatch = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(
      remote,
    );
    if (sshMatch) return sshMatch[1];
  }
  return '';
}

function readGitCurrentBranch(cwd) {
  try {
    return execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function readGitOriginUrl(cwd) {
  try {
    return execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function resolveClientSecret(env) {
  const inline = String(env.AXLE_OIDC_CLIENT_SECRET || '').trim();
  if (inline) return inline;
  const secretFile = String(env.AXLE_OIDC_CLIENT_SECRET_FILE || '').trim();
  if (secretFile) return readFileSync(secretFile, 'utf8').trim();
  return '';
}

async function fetchKeycloakAccessToken({ tokenUrl, clientId, clientSecret, fetchImpl, secrets }) {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });
  const res = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `OIDC client-credentials token request failed (${res.status}): ${sanitizeSecrets(text.slice(0, 300), secrets)}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('OIDC token endpoint returned non-JSON');
  }
  const token = typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : '';
  if (!token) throw new Error('OIDC token endpoint returned no access_token');
  return token;
}

export async function handleCredentialGet({
  stdinText = '',
  env = process.env,
  cwd = process.cwd(),
  fetchImpl = globalThis.fetch,
  getCurrentBranch = readGitCurrentBranch,
  getOriginUrl = readGitOriginUrl,
} = {}) {
  const input = parseGitCredentialInput(stdinText);
  const protocol = String(input.protocol || '').toLowerCase();
  const host = String(input.host || '').toLowerCase();
  if (protocol !== 'https' || host !== 'github.com') {
    throw new Error(
      `axle-git-credential-helper only serves https://github.com (got ${protocol || '<none>'}://${host || '<none>'})`,
    );
  }

  const tool = String(env.AXLE_AGENT_TOOL || '').trim();
  const branch = validateLocalAgentBranch(
    tool,
    String(env.AXLE_AGENT_GIT_BRANCH || '').trim() || getCurrentBranch(cwd),
  );

  const repo =
    String(env.AXLE_AGENT_GIT_REPO || '').trim() ||
    inferRepoFromPathOrRemote(input.path, getOriginUrl(cwd));
  if (!REPO_FULL_NAME_RE.test(repo)) {
    throw new Error(
      'could not determine GitHub owner/repo (set git config credential.useHttpPath true or AXLE_AGENT_GIT_REPO)',
    );
  }

  const controlApiBase = String(env.AXLE_CONTROL_API_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (!controlApiBase || !/^https?:\/\//i.test(controlApiBase)) {
    throw new Error('AXLE_CONTROL_API_URL must be set to an http(s) URL');
  }

  const secrets = [];
  let bearer = String(env.AXLE_CONTROL_API_BEARER_TOKEN || '').trim();
  if (bearer) {
    secrets.push(bearer);
  } else {
    const tokenUrl = String(env.AXLE_OIDC_TOKEN_URL || '').trim();
    const clientId = String(env.AXLE_OIDC_CLIENT_ID || '').trim();
    const clientSecret = resolveClientSecret(env);
    if (!tokenUrl || !clientId || !clientSecret) {
      throw new Error(
        'missing OIDC client credentials (set AXLE_OIDC_TOKEN_URL, AXLE_OIDC_CLIENT_ID, and AXLE_OIDC_CLIENT_SECRET or AXLE_OIDC_CLIENT_SECRET_FILE)',
      );
    }
    secrets.push(clientSecret);
    bearer = await fetchKeycloakAccessToken({
      tokenUrl,
      clientId,
      clientSecret,
      fetchImpl,
      secrets,
    });
    secrets.push(bearer);
  }

  const res = await fetchImpl(`${controlApiBase}/api/hub/agent-git/token`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ repo, branch }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `agent-git token broker refused request (${res.status}): ${sanitizeSecrets(text.slice(0, 300), secrets)}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('agent-git token broker returned non-JSON');
  }
  const ghToken = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
  const username =
    typeof parsed?.username === 'string' && parsed.username.trim()
      ? parsed.username.trim()
      : 'x-access-token';
  if (!ghToken) {
    throw new Error('agent-git token broker returned no token');
  }

  return [
    'protocol=https',
    'host=github.com',
    `username=${username}`,
    `password=${ghToken}`,
    '',
  ].join('\n');
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const action = String(argv[0] || '')
    .trim()
    .toLowerCase();
  if (action === 'store' || action === 'erase') {
    // Intentional no-op: short-lived GitHub App tokens are never stored on disk.
    return 0;
  }
  if (action !== 'get') {
    const stderr = io.stderr || process.stderr;
    stderr.write('usage: axle-git-credential-helper.mjs <get|store|erase>\n');
    return 2;
  }
  const stdinText = io.stdinText !== undefined ? io.stdinText : await readStdin();
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  try {
    const output = await handleCredentialGet({
      stdinText,
      env: io.env || process.env,
      cwd: io.cwd || process.cwd(),
      fetchImpl: io.fetchImpl || globalThis.fetch,
      getCurrentBranch: io.getCurrentBranch,
      getOriginUrl: io.getOriginUrl,
    });
    stdout.write(output);
    return 0;
  } catch (err) {
    stderr.write(`axle-git-credential-helper: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const code = await runCli();
  process.exit(code);
}

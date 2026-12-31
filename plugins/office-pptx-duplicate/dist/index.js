'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { duplicateSlides, MAX_INPUT_BYTES } = require('./pptx.js');

const AGENT_ID_RE = /^[a-z][a-z0-9-]{0,40}$/;
const HANDLE_RE = /^axle-artifact:[0-9a-f]{32}$/;
const INBOUND_NAME_RE = /^[A-Za-z0-9._ -]{1,180}\.pptx$/i;
const CONV_ID_RE = /^[A-Za-z0-9@._:+ =-]{1,512}$/;
const ARTIFACT_TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWED_ARG_KEYS = new Set([
  'inbound_name',
  'artifact',
  'slide',
  'copies',
  'replacements',
  'name',
]);
const MAX_NAME_LEN = 200;

function fail(message) {
  const err = new Error(message);
  err.name = 'PptxError';
  throw err;
}

function hasControlChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateAllowedAgents(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('Invalid allowedAgents: expected array');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !AGENT_ID_RE.test(item)) {
      fail('Invalid allowedAgents entry');
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function validateOutputName(value) {
  if (typeof value !== 'string') fail('name must be a string ending in .pptx');
  if (hasControlChars(value)) fail('name must not contain control characters');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LEN) fail('name must be between 1 and 200 characters');
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed === '.') {
    fail('name must be a single file name, not a path');
  }
  if (!/\.pptx$/i.test(trimmed) || trimmed.length <= 5) fail('name must end in .pptx with a non-empty stem');
  return trimmed;
}

function validateReplacements(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail('replacements must be an array');
  if (raw.length > 20) fail('replacements must contain at most 20 items');
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail(`replacements[${idx}] must be an object`);
    }
    for (const key of Object.keys(item)) {
      if (key !== 'find' && key !== 'text') fail(`Unsupported replacement field: ${key}`);
    }
    if (typeof item.find !== 'string' || !item.find.trim()) fail('replacement find must be a non-empty string');
    if (typeof item.text !== 'string') fail('replacement text must be a string');
    if (item.find.length > 500 || item.text.length > 500) fail('replacement text is too long');
    if (hasControlChars(item.find) || hasControlChars(item.text)) {
      fail('replacement text must not contain control characters');
    }
    return { find: item.find, text: item.text };
  });
}

function validateArgs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Arguments must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ARG_KEYS.has(key)) fail(`Unsupported argument: ${key}`);
  }
  const hasInbound = raw.inbound_name !== undefined;
  const hasArtifact = raw.artifact !== undefined;
  if (hasInbound === hasArtifact) fail('pass exactly one of inbound_name or artifact');
  const out = {
    slide: raw.slide,
    copies: raw.copies === undefined ? 2 : raw.copies,
    replacements: validateReplacements(raw.replacements),
  };
  if (hasInbound) {
    if (typeof raw.inbound_name !== 'string' || !INBOUND_NAME_RE.test(raw.inbound_name.trim())) {
      fail('inbound_name must be a single .pptx file name, not a path');
    }
    out.inbound_name = raw.inbound_name.trim();
  } else {
    if (typeof raw.artifact !== 'string' || !HANDLE_RE.test(raw.artifact.trim())) {
      fail('artifact must be an axle-artifact handle');
    }
    out.artifact = raw.artifact.trim();
  }
  if (!Number.isInteger(out.slide) || out.slide < 1) fail('slide must be a 1-based integer');
  if (!Number.isInteger(out.copies) || out.copies < 1 || out.copies > 4) {
    fail('copies must be an integer between 1 and 4');
  }
  if (raw.name !== undefined) out.name = validateOutputName(raw.name);
  return out;
}

function stateDirOf(opts = {}) {
  if (opts.stateDir) return opts.stateDir;
  const raw = process.env.OPENCLAW_STATE_DIR;
  return raw && raw.trim() ? raw.trim() : '/home/node/.openclaw/runtime';
}

function conversationOf(ctx = {}, opts = {}) {
  const raw = opts.conversationId || ctx.conversationId || ctx.sessionKey || ctx.sessionId || '';
  if (!raw) return '';
  const id = String(raw).trim();
  if (
    !CONV_ID_RE.test(id) ||
    id === '.' ||
    id === '..' ||
    id.includes('..') ||
    id.includes('/') ||
    id.includes('\\')
  ) {
    fail('conversation id is invalid');
  }
  return id;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

async function readRegularFile(filePath, maxBytes) {
  const lst = await fsp.lstat(filePath);
  if (!lst.isFile() || lst.isSymbolicLink()) fail('That file is not available.');
  if (lst.size <= 0 || lst.size > maxBytes) fail('That file is empty or larger than 8 MiB.');
  const fh = await fsp.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const again = await fh.stat();
    if (!again.isFile() || again.size !== lst.size) fail('That file is not available.');
    const buf = Buffer.alloc(again.size);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead !== buf.length) fail('That file is not available.');
    return buf;
  } finally {
    await fh.close();
  }
}

async function resolveInbound(stateDir, inboundName, conversationId) {
  if (!conversationId) fail('inbound folder for this conversation is not available');
  const inboundRoot = path.join(stateDir, 'media', 'inbound');
  let realRoot;
  try {
    realRoot = await fsp.realpath(inboundRoot);
  } catch {
    fail('inbound folder for this conversation is not available');
  }
  const convDir = path.join(realRoot, conversationId);
  let realConv;
  try {
    realConv = await fsp.realpath(convDir);
  } catch {
    fail('inbound folder for this conversation is not available');
  }
  if (!isInside(realRoot, realConv)) fail('inbound folder for this conversation is not available');
  let realFile;
  try {
    realFile = await fsp.realpath(path.join(realConv, inboundName));
  } catch {
    fail('inbound file is not available for this conversation');
  }
  if (!isInside(realConv, realFile)) fail('inbound file is not available for this conversation');
  const bytes = await readRegularFile(realFile, MAX_INPUT_BYTES);
  return { kind: 'inbound', bytes, name: inboundName };
}

function artifactBelongsToCaller(record, opts = {}) {
  const agentId = typeof opts.agentId === 'string' ? opts.agentId.trim() : '';
  const conversationId = typeof opts.conversationId === 'string' ? opts.conversationId.trim() : '';
  const recordAgent = typeof record.agentId === 'string' ? record.agentId.trim() : '';
  const recordConv = typeof record.conversationId === 'string' ? record.conversationId.trim() : '';
  if (agentId && recordAgent && agentId === recordAgent) return true;
  if (conversationId && recordConv && conversationId === recordConv) return true;
  return false;
}

async function resolveArtifact(stateDir, handle, opts = {}) {
  const id = handle.slice('axle-artifact:'.length);
  const dir = path.join(stateDir, 'media', 'outbound', 'axle-artifacts');
  let realDir;
  try {
    realDir = await fsp.realpath(dir);
  } catch {
    fail('artifact handle is unknown or expired');
  }
  const metaPath = path.join(realDir, `${id}.json`);
  let record;
  try {
    record = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
  } catch {
    fail('artifact handle is unknown or expired');
  }
  if (!record || record.id !== id || record.ext !== '.pptx') fail('artifact handle is not a PPTX');
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  if (
    !Number.isFinite(record.createdAt) ||
    now - record.createdAt > ARTIFACT_TTL_MS ||
    record.createdAt > now + 60_000
  ) {
    fail('artifact handle is unknown or expired');
  }
  if (!artifactBelongsToCaller(record, opts)) {
    fail('artifact handle does not belong to the calling persona or conversation');
  }
  const filePath = path.join(realDir, `${id}.pptx`);
  const realFile = await fsp.realpath(filePath);
  if (!isInside(realDir, realFile)) fail('artifact handle is unknown or expired');
  const bytes = await readRegularFile(realFile, MAX_INPUT_BYTES);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sha !== record.sha256) fail('artifact handle is unknown or expired');
  return { kind: 'artifact', bytes, name: record.name || `${id}.pptx` };
}

async function stageSource(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Arguments must be a JSON object');
  if (raw.path !== undefined || raw.file !== undefined || raw.bytes !== undefined || raw.content_base64 !== undefined) {
    fail('arbitrary filesystem paths and file bytes are refused');
  }
  const stateDir = stateDirOf(opts);
  if (raw.inbound_name !== undefined) {
    if (typeof raw.inbound_name !== 'string' || !INBOUND_NAME_RE.test(raw.inbound_name.trim())) {
      fail('inbound_name must be a single .pptx file name, not a path');
    }
    return resolveInbound(stateDir, raw.inbound_name.trim(), conversationOf({}, opts));
  }
  if (raw.artifact !== undefined) {
    if (typeof raw.artifact !== 'string' || !HANDLE_RE.test(raw.artifact.trim())) {
      fail('artifact must be an axle-artifact handle');
    }
    return resolveArtifact(stateDir, raw.artifact.trim(), opts);
  }
  fail('pass exactly one of inbound_name or artifact');
}

async function publishPptx(stateDir, bytes, name, agentId, conversationId) {
  const outbound = path.join(stateDir, 'media', 'outbound');
  await fsp.mkdir(path.join(outbound, 'axle-artifacts'), { recursive: true, mode: 0o750 });
  const dir = await fsp.realpath(path.join(outbound, 'axle-artifacts'));
  const root = await fsp.realpath(outbound);
  if (!isInside(root, dir) && dir !== root) fail('Artifact store is not available.');
  const id = crypto.randomBytes(16).toString('hex');
  const filePath = path.join(dir, `${id}.pptx`);
  const fh = await fsp.open(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o640,
  );
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } catch (err) {
    await fsp.unlink(filePath).catch(() => {});
    throw err;
  } finally {
    await fh.close();
  }
  const record = {
    name,
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    agentId,
    conversationId: conversationId || '',
    width: null,
    height: null,
    createdAt: Date.now(),
    id,
    ext: '.pptx',
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
  await fsp.writeFile(path.join(dir, `${id}.json`), JSON.stringify(record), { mode: 0o640 });
  return { handle: `axle-artifact:${id}`, record };
}

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['slide'],
  properties: {
    inbound_name: {
      type: 'string',
      description: 'Single .pptx file name from this conversation inbound media. Not a path.',
    },
    artifact: {
      type: 'string',
      description: 'axle-artifact handle of a PPTX already handed off. Not a path.',
    },
    slide: { type: 'integer', description: '1-based slide index to duplicate.' },
    copies: { type: 'integer', description: 'How many copies to insert after the source slide. Default 2.' },
    replacements: {
      type: 'array',
      description: 'Exact text replacements applied only to the copies.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['find', 'text'],
        properties: {
          find: { type: 'string' },
          text: { type: 'string' },
        },
      },
    },
    name: { type: 'string', description: 'Optional output file name ending in .pptx. A single name, not a path.' },
  },
};

function createTool(ctx, allowedAgents, opts = {}) {
  const allowed = validateAllowedAgents(allowedAgents);
  const agentId = ctx && typeof ctx.agentId === 'string' ? ctx.agentId.trim() : '';
  if (!agentId || !allowed.includes(agentId)) return null;
  return {
    name: 'office_pptx_duplicate_slides',
    description:
      'Duplicate slides of a user-authorized PPTX staged from this conversation inbound media or an axle-artifact handle. Edits only the copies, leaves original slides unchanged, checks that replacement text fits from shape geometry, and returns an editable PPTX artifact handle. Refuses arbitrary filesystem paths, file bytes, macros, and oversized packages. Does not widen the sandbox or use credentials.',
    parameters: TOOL_PARAMETERS,
    async execute(_toolCallId, params) {
      try {
        const args = validateArgs(params);
        const conversationId = conversationOf(ctx, opts);
        const staged = await stageSource(args, {
          ...opts,
          agentId,
          conversationId,
        });
        const result = duplicateSlides(staged.bytes, {
          slide: args.slide,
          copies: args.copies,
          replacements: args.replacements,
        });
        const published = await publishPptx(
          stateDirOf(opts),
          result.buffer,
          args.name || 'duplicated-slides.pptx',
          agentId,
          conversationId,
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                handle: published.handle,
                name: published.record.name,
                size: published.record.size,
                sha256: published.record.sha256,
                copiedSlides: result.copiedSlides,
                fit: result.fit,
              }),
            },
          ],
        };
      } catch (err) {
        const text = err && err.message ? String(err.message) : String(err);
        return { isError: true, content: [{ type: 'text', text }] };
      }
    },
  };
}

function register(pluginApi) {
  const cfg =
    pluginApi && pluginApi.pluginConfig && typeof pluginApi.pluginConfig === 'object'
      ? pluginApi.pluginConfig
      : {};
  const allowedAgents = validateAllowedAgents(cfg.allowedAgents);
  if (pluginApi && typeof pluginApi.registerTool === 'function') {
    pluginApi.registerTool((ctx) => createTool(ctx, allowedAgents), {
      name: 'office_pptx_duplicate_slides',
    });
  }
}

module.exports = register;
module.exports.register = register;
module.exports.validateAllowedAgents = validateAllowedAgents;
module.exports.validateArgs = validateArgs;
module.exports.stageSource = stageSource;
module.exports.conversationOf = conversationOf;
module.exports.createTool = createTool;
module.exports.duplicateSlides = duplicateSlides;

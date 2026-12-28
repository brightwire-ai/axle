'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { parseJson5 } = require('./json5');

const DEFAULT_SPECIALISTS_PATH = '/home/node/.openclaw/overlay/specialists.local.json5';
const AGENT_ID_RE = /^[a-z][a-z0-9-]{0,40}$/;
const FOLLOW_UP_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const MAX_FIELD_CHARS = 8000;
const MAX_WAIT_MS = 300_000;
const DEFAULT_IN_PROCESS_WAIT_MS = 240_000;
const INTERNAL_CHANNELS = new Set([
  'webchat',
  'internal',
  'heartbeat',
  'cron',
  'webhook',
  'voice',
  'sessions_send',
  'none',
  'cli',
  'openclaw',
]);

function defaultConfig() {
  return {
    enabled: false,
    specialistsPath: DEFAULT_SPECIALISTS_PATH,
    allowedCallers: ['main'],
    dispatchMode: 'sessions_send',
    requestSessions: false,
    waitTimeoutMs: 0,
  };
}

function normalizeConfig(raw) {
  const base = defaultConfig();
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const enabled = cfg.enabled === true;
  const specialistsPath =
    typeof cfg.specialistsPath === 'string' && cfg.specialistsPath.trim()
      ? cfg.specialistsPath.trim()
      : base.specialistsPath;
  const callersRaw = Array.isArray(cfg.allowedCallers) ? cfg.allowedCallers : base.allowedCallers;
  const allowedCallers = callersRaw
    .filter((id) => typeof id === 'string' && AGENT_ID_RE.test(id.trim()))
    .map((id) => id.trim());
  let dispatchMode = 'sessions_send';
  if (cfg.dispatchMode !== undefined && cfg.dispatchMode !== null && cfg.dispatchMode !== '') {
    dispatchMode =
      cfg.dispatchMode === 'sessions_send' || cfg.dispatchMode === 'subagent'
        ? cfg.dispatchMode
        : 'invalid';
  }
  const requestSessions = cfg.requestSessions === true;
  const waitNum = Number(cfg.waitTimeoutMs);
  const waitTimeoutMs =
    Number.isFinite(waitNum) && waitNum > 0 ? Math.min(Math.floor(waitNum), MAX_WAIT_MS) : 0;
  return {
    enabled,
    specialistsPath,
    allowedCallers: allowedCallers.length ? [...new Set(allowedCallers)] : ['main'],
    dispatchMode,
    requestSessions,
    waitTimeoutMs,
  };
}

function compactText(raw, max) {
  const clean = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function createIndexCache() {
  let cachedPath = '';
  let cachedMtimeMs = -1;
  let cachedSize = -1;
  let cachedSeats = [];

  function reset() {
    cachedPath = '';
    cachedMtimeMs = -1;
    cachedSize = -1;
    cachedSeats = [];
  }

  function loadActiveSeats(filePath) {
    try {
      const st = fs.statSync(filePath);
      if (filePath === cachedPath && st.mtimeMs === cachedMtimeMs && st.size === cachedSize) {
        return cachedSeats;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const doc = raw.trim() ? parseJson5(raw) : {};
      const map = doc && typeof doc.specialists === 'object' && doc.specialists ? doc.specialists : {};
      const seats = [];
      for (const [id, entry] of Object.entries(map)) {
        if (!AGENT_ID_RE.test(id)) continue;
        if (!entry || typeof entry !== 'object' || entry.status !== 'active') continue;
        const owns = compactText(entry.owns || entry.description || entry.name || id, 96);
        const doesNotOwn = compactText(entry.doesNotOwn || '', 64);
        const handoffRule = compactText(entry.handoffRule || '', 96);
        seats.push({
          id,
          name: compactText(entry.name || id, 48),
          owns,
          doesNotOwn,
          handoffRule,
          exclusiveDomains: Array.isArray(entry.exclusiveDomains)
            ? entry.exclusiveDomains.filter((d) => typeof d === 'string')
            : [],
        });
      }
      seats.sort((a, b) => a.id.localeCompare(b.id));
      cachedPath = filePath;
      cachedMtimeMs = st.mtimeMs;
      cachedSize = st.size;
      cachedSeats = seats;
      return seats;
    } catch {
      cachedPath = '';
      cachedMtimeMs = -1;
      cachedSize = -1;
      cachedSeats = [];
      return [];
    }
  }

  return { loadActiveSeats, reset };
}

function buildDescription(seats) {
  const lines = [
    'Delegate domain-owned work to an active specialist seat with a structured SS33 handoff packet. Never refuse a request owned by an active specialist below.',
    'Active specialists:',
  ];
  for (const s of seats) {
    const extra = s.doesNotOwn ? ` (not: ${s.doesNotOwn})` : '';
    lines.push(`- ${s.id}: ${s.owns}${extra}`);
  }
  return lines.join('\n');
}

function buildParametersSchema(seats) {
  const ids = seats.map((s) => s.id);
  return {
    type: 'object',
    additionalProperties: false,
    required: ['specialist', 'objective', 'context', 'expected_output'],
    properties: {
      specialist: {
        type: 'string',
        enum: ids,
        description: 'Target active specialist agent ID.',
      },
      objective: {
        type: 'string',
        description: 'Clear, actionable task for the specialist to execute.',
      },
      context: {
        type: 'string',
        description: 'Relevant facts, identifiers, dates, constraints, and requester intent.',
      },
      expected_output: {
        type: 'string',
        description: 'Exact summary, artifact, draft ID, or facts the specialist should return.',
      },
      follow_up_key: {
        type: 'string',
        description: 'Optional alphanumeric thread/request correlation key (1-64 chars).',
      },
    },
  };
}

function cleanRequiredField(value, name) {
  if (typeof value !== 'string') return { error: `${name} must be a non-empty string` };
  const trimmed = value.trim();
  if (!trimmed) return { error: `${name} must be a non-empty string` };
  if (trimmed.length > MAX_FIELD_CHARS) {
    return { error: `${name} exceeds ${MAX_FIELD_CHARS} characters` };
  }
  return { value: trimmed };
}

function validateInput(params, seats) {
  const p = params && typeof params === 'object' ? params : {};
  const specialistRaw = typeof p.specialist === 'string' ? p.specialist.trim() : '';
  if (!AGENT_ID_RE.test(specialistRaw)) {
    return { error: 'specialist must be an active specialist ID' };
  }
  const seat = seats.find((s) => s.id === specialistRaw);
  if (!seat) {
    const activeList = seats.map((s) => s.id).join(', ') || 'none';
    return { error: `unknown or inactive specialist "${specialistRaw}" (active: ${activeList})` };
  }
  const objective = cleanRequiredField(p.objective, 'objective');
  if (objective.error) return objective;
  const context = cleanRequiredField(p.context, 'context');
  if (context.error) return context;
  const expectedOutput = cleanRequiredField(p.expected_output, 'expected_output');
  if (expectedOutput.error) return expectedOutput;

  let followUpKey = '';
  if (p.follow_up_key !== undefined && p.follow_up_key !== null && p.follow_up_key !== '') {
    if (typeof p.follow_up_key !== 'string' || !FOLLOW_UP_RE.test(p.follow_up_key.trim())) {
      return { error: 'follow_up_key must be 1-64 characters of [A-Za-z0-9._-]' };
    }
    followUpKey = p.follow_up_key.trim();
  }

  return {
    seat,
    specialist: specialistRaw,
    objective: objective.value,
    context: context.value,
    expectedOutput: expectedOutput.value,
    followUpKey,
  };
}

function resolveTargetSessionKey(specialist, followUpKey, requestSessions) {
  if (!requestSessions) return `agent:${specialist}:main`;
  const raw = followUpKey
    ? followUpKey.toLowerCase().replace(/[^a-z0-9._-]/g, '-')
    : crypto.randomBytes(6).toString('hex');
  return `agent:${specialist}:req:${raw}`;
}

function formatHandoffPacket(validated) {
  const sections = [
    `# Handoff to ${validated.specialist}`,
    '',
    '## Objective',
    validated.objective,
    '',
    '## Context',
    validated.context,
    '',
    '## Expected Output',
    validated.expectedOutput,
  ];
  if (validated.followUpKey) {
    sections.push('', '## Follow-up Key', validated.followUpKey);
  }
  return `${sections.join('\n')}\n`;
}

function extractLastAssistantText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant') continue;
    if (typeof msg.content === 'string' && msg.content.trim()) return msg.content.trim();
    if (Array.isArray(msg.content)) {
      const parts = msg.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text.trim())
        .filter(Boolean);
      if (parts.length) return parts.join('\n');
    }
  }
  return '';
}

function normalizeChannelName(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function hasExternalChatRoute(ctx) {
  if (!ctx || typeof ctx !== 'object') return false;
  const msgChannel = normalizeChannelName(ctx.messageChannel);
  if (msgChannel && INTERNAL_CHANNELS.has(msgChannel)) return false;
  const dc =
    ctx.deliveryContext && typeof ctx.deliveryContext === 'object' ? ctx.deliveryContext : null;
  const dcChannel = normalizeChannelName(dc?.channel);
  const dcTo = typeof dc?.to === 'string' ? dc.to.trim() : '';
  if (!dcChannel || INTERNAL_CHANNELS.has(dcChannel) || !dcTo) return false;
  if (msgChannel && msgChannel !== dcChannel) return false;
  return true;
}

function resolveDispatchPlan(cfg, ctx) {
  if (cfg.dispatchMode !== 'sessions_send' && cfg.dispatchMode !== 'subagent') {
    return {
      mode: 'invalid',
      fallback: false,
      waitTimeoutMs: 0,
      error: 'unsupported dispatchMode; expected "sessions_send" or "subagent"',
    };
  }
  if (cfg.dispatchMode === 'subagent') {
    return {
      mode: 'subagent',
      fallback: false,
      waitTimeoutMs: cfg.waitTimeoutMs,
    };
  }
  if (hasExternalChatRoute(ctx)) {
    return {
      mode: 'sessions_send',
      fallback: false,
      waitTimeoutMs: 0,
    };
  }
  return {
    mode: 'subagent',
    fallback: true,
    waitTimeoutMs: cfg.waitTimeoutMs > 0 ? cfg.waitTimeoutMs : DEFAULT_IN_PROCESS_WAIT_MS,
  };
}

function jsonResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: payload,
  };
}

module.exports = {
  DEFAULT_SPECIALISTS_PATH,
  DEFAULT_IN_PROCESS_WAIT_MS,
  defaultConfig,
  normalizeConfig,
  createIndexCache,
  buildDescription,
  buildParametersSchema,
  validateInput,
  resolveTargetSessionKey,
  formatHandoffPacket,
  extractLastAssistantText,
  hasExternalChatRoute,
  resolveDispatchPlan,
  jsonResult,
};

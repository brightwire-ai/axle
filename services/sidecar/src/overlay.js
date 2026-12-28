// Tenant-side application of an approved request (PRD 12.3): merge a patch
// into one overlay file atomically, within the pack/tenant limits and the
// overlay contract (PRD 10.5: the overlay owns agents.entries, channel
// accounts, bindings, tenant MCP entries; any base-owned key is refused and
// reported as a policy event).
//
// 2026-09-24: accounts.local.json5 + bindings.local.json5 are patchable so hub can
// set channel dmPolicy / routes without pod exec (tenant-migration.md 5b, channels.md §5).

import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseJson5 } from './json5.js';
import { awaitOverlayAdmission } from './overlay-admission.js';

export const OVERLAY_CONTRACT = Object.freeze({
  'agents.local.json5': {
    kind: 'entries',
    root: 'entries',
    entryIdRe: /^[a-z][a-z0-9-]{0,30}$/,
    entryKeys: ['name', 'model', 'description', 'identity', 'skills'],
    // Pack-owned (gateway templates GT04/GT05): seeded and refreshed by compose-config from the pack, never
    // patched. A merge keeps them, so a persona request cannot drop or widen a seat's tool policy.
    // `model` stays patchable between boots. With pack.refreshPersonaPolicy, the next boot copies the pack
    // chain (primary and fallbacks) back unless pack.seatModelOverrides names the seat. The coding-model
    // standard then pins engineering and drops subagents.model on pack seats. A runtime specialist
    // (specialists.local.json5) keeps its own subagents.model. That standard outranks the pack and the override.
    seedOnlyKeys: ['tools', 'subagents'],
    limitKey: 'maxPersonas',
  },
  'mcp.local.json5': {
    kind: 'entries',
    root: null,
    // Longer than an agent id: a runtime specialist's document client is `<provider>-<id>`.
    entryIdRe: /^[a-z][a-z0-9-]{0,62}$/,
    entryKeys: ['type', 'url', 'headers', 'enabled'],
    // `transport` is pack-owned the same way tools are: the specialist reconciler sets it on a
    // loopback document client. A control-api directive does not receive that pack key.
    limitKey: null,
  },
  'accounts.local.json5': {
    kind: 'channel-accounts',
    channels: ['mattermost', 'msteams', 'telegram', 'discord', 'slack'],
    accountIdRe: /^[a-z][a-z0-9_-]{0,40}$/,
    accountKeys: [
      'name',
      'enabled',
      'dmPolicy',
      'groupPolicy',
      'allowFrom',
      'groupAllowFrom',
      'requireMention',
      'botToken',
      'replyStyle',
      'tokenFile',
    ],
    dmPolicies: ['open', 'pairing', 'allowlist', 'disabled'],
  },
  'bindings.local.json5': {
    kind: 'bindings',
    routeKeys: ['type', 'agentId', 'match'],
  },
});

export class OverlayPolicyError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.policyEvent = true;
    this.detail = detail;
  }
}

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

/**
 * Validate a patch against the file's contract; returns normalised work for apply. `packKeys` lets a
 * sidecar-internal writer (the model-chain reconciler, MS10) set listed pack-owned keys; directives
 * from the Control API never pass it.
 */
export function validatePatch(file, patch, op, { packKeys = [] } = {}) {
  const c = OVERLAY_CONTRACT[file];
  if (!c) throw new OverlayPolicyError(`overlay file ${file} is not patchable`, { file });
  if (!['merge', 'remove', 'replace'].includes(op)) throw new Error(`unsupported op ${op}`);
  if (!isPlainObject(patch)) throw new Error('patch must be an object');

  if (c.kind === 'entries') {
    if (op === 'replace') throw new Error('replace op is only for bindings.local.json5');
    const container = c.root ? patch[c.root] : patch;
    const extraTop = Object.keys(patch).filter((k) => (c.root ? k !== c.root : false));
    if (extraTop.length) {
      throw new OverlayPolicyError(
        `patch sets base-owned or unknown keys: ${extraTop.join(', ')}`,
        {
          file,
          keys: extraTop,
        },
      );
    }
    if (!isPlainObject(container))
      throw new Error(`patch.${c.root || ''} must be an object of entries`);
    const entries = {};
    for (const [id, body] of Object.entries(container)) {
      if (!c.entryIdRe.test(id))
        throw new OverlayPolicyError(`entry id ${id} is invalid`, { file, id });
      if (op === 'remove') {
        entries[id] = null;
        continue;
      }
      if (!isPlainObject(body)) throw new Error(`entry ${id} must be an object`);
      const seedOnly = Object.keys(body).filter(
        (k) => (c.seedOnlyKeys || []).includes(k) && !packKeys.includes(k),
      );
      if (seedOnly.length) {
        throw new OverlayPolicyError(
          `entry ${id} sets pack-owned keys: ${seedOnly.join(', ')} (change the pack, not the overlay)`,
          {
            file,
            keys: seedOnly,
          },
        );
      }
      const bad = Object.keys(body).filter(
        (k) => !c.entryKeys.includes(k) && !packKeys.includes(k),
      );
      if (bad.length) {
        throw new OverlayPolicyError(
          `entry ${id} sets keys outside the overlay contract: ${bad.join(', ')}`,
          {
            file,
            id,
            keys: bad,
          },
        );
      }
      // OpenClaw reads agents.entries.*.identity as an object ({name, emoji, theme}); a plain string
      // passes JSON5 and crash-loops the gateway on restart (CI Oct 18 SEV2, request 68ece343). null
      // clears the key (merge-patch semantics) and stays valid.
      if ('identity' in body && body.identity !== null && !isPlainObject(body.identity)) {
        throw new OverlayPolicyError(
          `entry ${id} identity must be an object ({name, emoji, ...}), not a ${Array.isArray(body.identity) ? 'array' : typeof body.identity}`,
          { file, id, identity: Array.isArray(body.identity) ? 'array' : typeof body.identity },
        );
      }
      entries[id] = body;
    }
    if (!Object.keys(entries).length) throw new Error('patch has no entries');
    return { kind: 'entries', entries };
  }

  if (c.kind === 'channel-accounts') {
    if (op === 'replace') throw new Error('replace op is only for bindings.local.json5');
    const channels = {};
    for (const [ch, body] of Object.entries(patch)) {
      if (!c.channels.includes(ch)) {
        throw new OverlayPolicyError(`channel ${ch} is not patchable`, { file, channel: ch });
      }
      if (!isPlainObject(body) || !isPlainObject(body.accounts)) {
        throw new Error(`patch.${ch}.accounts must be an object`);
      }
      const accounts = {};
      for (const [id, acct] of Object.entries(body.accounts)) {
        if (!c.accountIdRe.test(id))
          throw new OverlayPolicyError(`account id ${id} is invalid`, { file, id });
        if (op === 'remove') {
          accounts[id] = null;
          continue;
        }
        if (!isPlainObject(acct)) throw new Error(`account ${id} must be an object`);
        const bad = Object.keys(acct).filter((k) => !c.accountKeys.includes(k));
        if (bad.length) {
          throw new OverlayPolicyError(
            `account ${id} sets keys outside the overlay contract: ${bad.join(', ')}`,
            {
              file,
              id,
              keys: bad,
            },
          );
        }
        if (acct.dmPolicy != null && !c.dmPolicies.includes(String(acct.dmPolicy))) {
          throw new OverlayPolicyError(
            `account ${id} dmPolicy must be one of ${c.dmPolicies.join('|')}`,
            {
              file,
              id,
              dmPolicy: acct.dmPolicy,
            },
          );
        }
        if (
          typeof acct.botToken === 'string' &&
          acct.botToken &&
          !/^\$\{[A-Z][A-Z0-9_]*\}$/.test(acct.botToken)
        ) {
          throw new OverlayPolicyError(`account ${id} botToken must be a \${ENV} placeholder`, {
            file,
            id,
          });
        }
        if (acct.allowFrom != null && !Array.isArray(acct.allowFrom)) {
          throw new Error(`account ${id} allowFrom must be an array`);
        }
        if (acct.groupAllowFrom != null && !Array.isArray(acct.groupAllowFrom)) {
          throw new Error(`account ${id} groupAllowFrom must be an array`);
        }
        accounts[id] = acct;
      }
      if (!Object.keys(accounts).length) throw new Error(`patch.${ch}.accounts has no entries`);
      channels[ch] = accounts;
    }
    if (!Object.keys(channels).length) throw new Error('patch has no channel accounts');
    return { kind: 'channel-accounts', channels };
  }

  if (c.kind === 'bindings') {
    const routes = Array.isArray(patch.routes) ? patch.routes : null;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!routes || !routes.length) throw new Error('patch.routes must be a non-empty array');
    const extra = Object.keys(patch).filter((k) => k !== 'routes');
    if (extra.length) {
      throw new OverlayPolicyError(`bindings patch only allows routes: ${extra.join(', ')}`, {
        file,
        keys: extra,
      });
    }
    for (const r of routes) {
      if (!isPlainObject(r)) throw new Error('each route must be an object');
      const bad = Object.keys(r).filter((k) => !c.routeKeys.includes(k));
      if (bad.length) {
        throw new OverlayPolicyError(`route sets unknown keys: ${bad.join(', ')}`, {
          file,
          keys: bad,
        });
      }
      if (r.type !== 'route') throw new OverlayPolicyError('route.type must be route', { file });
      if (typeof r.agentId !== 'string' || !/^[a-z][a-z0-9-]{0,40}$/.test(r.agentId)) {
        throw new OverlayPolicyError('route.agentId invalid', { file });
      }
      if (
        !isPlainObject(r.match) ||
        typeof r.match.channel !== 'string' ||
        typeof r.match.accountId !== 'string'
      ) {
        throw new OverlayPolicyError('route.match needs channel and accountId', { file });
      }
      const mkeys = Object.keys(r.match).filter(
        (k) => !['channel', 'accountId', 'peer'].includes(k),
      );
      if (mkeys.length)
        throw new OverlayPolicyError(`route.match sets unknown keys: ${mkeys.join(', ')}`, {
          file,
          keys: mkeys,
        });
      if (r.match.peer != null) {
        const p = r.match.peer;
        if (
          !isPlainObject(p) ||
          Object.keys(p).some((k) => k !== 'kind' && k !== 'id') ||
          !['direct', 'group', 'channel'].includes(p.kind) ||
          typeof p.id !== 'string' ||
          !p.id.trim() ||
          p.id.length > 256
        ) {
          throw new OverlayPolicyError(
            'route.match.peer must be {kind: direct|group|channel, id}',
            { file },
          );
        }
      }
    }
    return { kind: 'bindings', routes, op };
  }

  throw new Error(`unknown contract kind for ${file}`);
}

/** Pure merge for contract-shaped docs. */
export function applyPatchToDoc(file, doc, work, op) {
  const c = OVERLAY_CONTRACT[file];
  if (work.kind === 'entries') {
    const out = isPlainObject(doc) ? { ...doc } : {};
    const target = c.root ? { ...(isPlainObject(out[c.root]) ? out[c.root] : {}) } : out;
    for (const [id, body] of Object.entries(work.entries)) {
      if (op === 'remove' || body === null) delete target[id];
      else {
        // Merge-patch semantics per entry key: null removes the key (e.g. `model: null` = inherit again).
        const merged = { ...(isPlainObject(target[id]) ? target[id] : {}), ...body };
        for (const [k, v] of Object.entries(body)) if (v === null) delete merged[k];
        target[id] = merged;
      }
    }
    if (c.root) out[c.root] = target;
    return c.root ? out : target;
  }
  if (work.kind === 'channel-accounts') {
    const out = isPlainObject(doc) ? cloneJson(doc) : {};
    for (const [ch, accounts] of Object.entries(work.channels)) {
      if (!isPlainObject(out[ch])) out[ch] = {};
      if (!isPlainObject(out[ch].accounts)) out[ch].accounts = {};
      for (const [id, body] of Object.entries(accounts)) {
        if (op === 'remove' || body === null) delete out[ch].accounts[id];
        else
          out[ch].accounts[id] = {
            ...(isPlainObject(out[ch].accounts[id]) ? out[ch].accounts[id] : {}),
            ...body,
          };
      }
    }
    return out;
  }
  if (work.kind === 'bindings') {
    // A peer route (one channel to one seat) is a different route from the account-wide one on the same bot.
    const keyOf = (r) => {
      const p = r?.match?.peer;
      const peer =
        p && typeof p === 'object' ? `:${p.kind || ''}:${String(p.id || '').toLowerCase()}` : '';
      return `${r?.match?.channel || ''}:${r?.match?.accountId || ''}${peer}`;
    };
    if (work.op === 'replace') return work.routes.slice();
    const cur = Array.isArray(doc) ? doc.slice() : [];
    if (work.op === 'remove') {
      const drop = new Set(work.routes.map(keyOf));
      return cur.filter((r) => !drop.has(keyOf(r)));
    }
    const map = new Map(cur.map((r) => [keyOf(r), r]));
    for (const r of work.routes) map.set(keyOf(r), r);
    return [...map.values()];
  }
  throw new Error('applyPatchToDoc: unknown work kind');
}

/**
 * OpenClaw 2026.9.5 rule (live finding): a roster with more than one agent is
 * only valid when the base sets agents.ownership="explicit" or exactly one
 * entry carries the legacy default=true marker.
 */
export function checkRosterRule(nextDoc, baseConfig) {
  const entries = nextDoc?.entries && typeof nextDoc.entries === 'object' ? nextDoc.entries : {};
  const ids = Object.keys(entries);
  if (ids.length <= 1) return;
  if (baseConfig?.agents?.ownership === 'explicit') return;
  const marked = ids.filter((id) => entries[id]?.default === true);
  if (marked.length === 1) return;
  throw new OverlayPolicyError(
    'multi-agent roster needs agents.ownership="explicit" in the operator base (spoke chart gateway.agents.ownership) or exactly one legacy default=true entry',
    { rule: 'agents.ownership', entries: ids.length },
  );
}

export async function applyOverlayPatch({
  overlayDir,
  file,
  patch,
  op = 'merge',
  limits = {},
  tenantMeta = {},
  baseConfig = null,
  packKeys = [],
}) {
  const work = validatePatch(file, patch, op, { packKeys });
  // Included overlay files are inputs to OpenClaw's startup config-guard.
  // A write while that guard's two reads are in flight exits the gateway.
  await awaitOverlayAdmission();
  const c = OVERLAY_CONTRACT[file];
  const path = join(overlayDir, basename(file));
  let before = '';
  try {
    before = await fs.readFile(path, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const doc = before.trim() ? parseJson5(before) : c.kind === 'bindings' ? [] : {};
  const next = applyPatchToDoc(file, doc, work, op);
  let limit = null;
  if (c.kind === 'entries' && c.limitKey) {
    const candidates = [
      limits?.[c.limitKey],
      tenantMeta?.[c.limitKey],
      tenantMeta?.budgets?.[c.limitKey],
    ]
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0);
    if (candidates.length) limit = Math.min(...candidates);
    const count = Object.keys((c.root ? next[c.root] : next) || {}).length;
    if (limit !== null && count > limit) {
      throw new OverlayPolicyError(`${c.limitKey} ${limit} reached (would be ${count})`, {
        file,
        limit,
        count,
      });
    }
  }
  if (file === 'agents.local.json5') checkRosterRule(next, baseConfig);
  const header =
    `// Tenant-owned overlay (${file}). Written by the Axle sidecar from an approved request;\n` +
    `// the operator base owns everything outside the overlay contract (PRD 10.5).\n`;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const body = header + JSON.stringify(next, null, 2) + '\n';
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  await fs.writeFile(tmp, body, { mode: 0o640 });
  if (before) {
    await fs
      .writeFile(join(dirname(path), `.${basename(path)}.prev`), before, { mode: 0o640 })
      .catch(() => {});
  }
  await fs.rename(tmp, path);
  const entryNames =
    work.kind === 'entries'
      ? Object.keys(work.entries)
      : work.kind === 'channel-accounts'
        ? Object.entries(work.channels).flatMap(([ch, a]) =>
            Object.keys(a).map((id) => `${ch}:${id}`),
          )
        : work.routes.map(
            (r) =>
              `${r.match.channel}:${r.match.accountId}${r.match.peer ? `:${r.match.peer.kind}:${r.match.peer.id}` : ''}`,
          );
  const count =
    work.kind === 'bindings'
      ? next.length
      : work.kind === 'channel-accounts'
        ? Object.values(next).reduce((n, ch) => n + Object.keys(ch?.accounts || {}).length, 0)
        : c.root
          ? Object.keys(next[c.root] || {}).length
          : Object.keys(next).length;
  return {
    path,
    op,
    entries: entryNames,
    count,
    limit,
    bytes: Buffer.byteLength(body),
    hadPrevious: Boolean(before),
  };
}

/** Roll a failed apply back to the kept previous copy. */
export async function rollbackOverlay({ overlayDir, file }) {
  await awaitOverlayAdmission();
  const path = join(overlayDir, basename(file));
  const prev = join(dirname(path), `.${basename(path)}.prev`);
  try {
    const before = await fs.readFile(prev);
    const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.rollback`);
    await fs.writeFile(tmp, before, { mode: 0o640 });
    await fs.rename(tmp, path);
    return { rolledBack: true, from: prev };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return { rolledBack: false, reason: 'no previous copy' };
  }
}

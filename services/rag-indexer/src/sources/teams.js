// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// RG13: explicitly approved Teams channel threads through governed MCP only.
// No chat/DM API, provider credential or fabricated user identity. Actor ACL still
// applies at the Teams server. A root timestamp does not cover reply edits, so we
// read every allowed thread and let the content hash suppress unchanged embeddings.
const { GovernedMcp } = require('../mcp');
const { runConnector } = require('./connector');

function channels(env) {
  if (env.TEAMS_FULL_AUDIENCE_APPROVED !== 'true')
    throw new Error('Teams needs full-audience approval before shared-corpus ingestion');
  let value;
  try {
    value = JSON.parse(env.TEAMS_CHANNELS_JSON || '[]');
  } catch {
    throw new Error('invalid Teams channel allowlist JSON');
  }
  if (!Array.isArray(value) || !value.length || value.length > 40)
    throw new Error('Teams channel allowlist must contain 1–40 explicit channels');
  const seen = new Set();
  return value.map((c) => {
    if (
      !c ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(c.team_id || '') ||
      !/^19:[^\s/]+@thread\.(?:tacv2|skype)$/.test(c.channel_id || '')
    )
      throw new Error('invalid Teams channel allowlist entry');
    const key = `${c.team_id.toLowerCase()}/${c.channel_id}`;
    if (seen.has(key)) throw new Error('duplicate Teams channel allowlist entry');
    seen.add(key);
    return { team_id: c.team_id.toLowerCase(), channel_id: c.channel_id };
  });
}
// Opt-in retention reconcile for conversation threads. Default off: current behaviour.
function retentionReconcile(env) {
  return env.TEAMS_RECONCILE_DELETED === 'true';
}
function bound(raw, fallback, maximum) {
  const n = Number(raw || fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > maximum)
    throw new Error('invalid Teams crawl bound');
  return n;
}
function textBody(m) {
  let s = String(m.body?.content || '');
  if (m.body?.contentType?.toLowerCase() !== 'html') return s.trim();
  s = s
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (full, e) => {
      if (e[0] !== '#') return entities[e.toLowerCase()] || full;
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
        ? String.fromCodePoint(n)
        : '\ufffd';
    })
    .trim();
}
function citation(raw) {
  try {
    const u = new URL(raw);
    if (
      u.protocol === 'https:' &&
      ['teams.microsoft.com', 'teams.cloud.microsoft'].includes(u.hostname) &&
      !u.username &&
      !u.password &&
      u.pathname.startsWith('/l/message/')
    )
      return u.href;
  } catch {
    /* reject invalid provider permalink */
  }
  throw new Error('Teams root has no valid message permalink');
}
async function pages(client, server, tool, args, maxPages, maxItems) {
  const out = [],
    ids = new Set(),
    cursors = new Set();
  let token;
  for (let p = 0; p < maxPages; p++) {
    const page = await client.callStructured(server, tool, {
      ...args,
      top: 50,
      ...(token ? { page_token: token } : {}),
    });
    if (!Array.isArray(page.messages) || typeof page.has_more !== 'boolean')
      throw new Error('Teams structured page is incomplete');
    for (const m of page.messages) {
      if (!m || typeof m.id !== 'string' || !m.id) throw new Error('Teams message has no id');
      if (ids.has(m.id)) continue;
      ids.add(m.id);
      out.push(m);
      if (out.length > maxItems) throw new Error('Teams item cap reached; crawl incomplete');
    }
    if (!page.has_more) return out;
    token = page.page_token;
    if (typeof token !== 'string' || !token || cursors.has(token))
      throw new Error('Teams paging cursor missing or repeated; crawl incomplete');
    cursors.add(token);
  }
  throw new Error('Teams page cap reached; crawl incomplete');
}
async function run({ ragUrl, log = () => {}, env = process.env, mcp, fetchImpl = fetch } = {}) {
  const allowed = channels(env); // Validate before any provider call.
  const maxPages = bound(env.TEAMS_MAX_PAGES, 50, 200);
  const maxThreads = bound(env.TEAMS_MAX_THREADS, 2000, 10000);
  const maxReplies = bound(env.TEAMS_MAX_REPLIES, 2000, 10000);
  const client = mcp || GovernedMcp.fromEnv(env, { fetchImpl });
  const server = 'ms-teams';
  const tools = await client.listTools(server);
  for (const tool of ['teams_get_channel', 'teams_list_messages', 'teams_list_replies']) {
    if (!tools.has(tool)) throw new Error(`${tool} is not available to this tenant`);
  }
  const result = await runConnector({
    name: 'teams',
    collection: 'conversations',
    ragUrl,
    env,
    log,
    fetchImpl,
    // Thread removal/retention is opt-in (TEAMS_RECONCILE_DELETED=true) until the owner
    // decides retention. When on, reconcile only teams:// rows in the shared
    // conversations collection, never another provider's rows.
    reconcile: retentionReconcile(env),
    reconcileScope: 'teams://',
    requireComplete: true,
    listItems: async () => {
      const items = [];
      let listedChannels = 0;
      for (const c of allowed) {
        const detail = await client.callStructured(server, 'teams_get_channel', c);
        if (detail.channel?.id !== c.channel_id) {
          throw new Error('Teams channel metadata does not match the allowlist entry');
        }
        if (detail.channel?.membershipType !== 'standard') {
          // A verified private or shared channel is no longer a public source. With retention
          // reconcile on, leave its threads out of the live set so they are removed; otherwise
          // keep refusing the run as before.
          if (
            retentionReconcile(env) &&
            ['private', 'shared'].includes(detail.channel?.membershipType)
          ) {
            log(
              `teams: channel ${c.channel_id} is ${detail.channel.membershipType}; its indexed threads leave the live set`,
            );
            listedChannels++;
            continue;
          }
          throw new Error('Teams ingestion accepts only verified standard public channels');
        }
        const roots = await pages(client, server, 'teams_list_messages', c, maxPages, maxThreads);
        for (const root of roots) {
          if (root.replyToId) throw new Error('Teams root listing returned a reply');
          if (root.deletedDateTime) continue;
          const title = String(
            root.subject || root.summary || textBody(root).slice(0, 120) || `Thread ${root.id}`,
          ).trim();
          items.push({
            key: [c.team_id, c.channel_id, root.id].map(encodeURIComponent).join('/'),
            name: title,
            title,
            url: citation(root.webUrl),
            meta: { team_id: c.team_id, channel_id: c.channel_id, root_id: root.id },
            root,
            channel: c,
          });
          if (items.length > maxThreads)
            throw new Error('Teams thread cap reached; crawl incomplete');
        }
        listedChannels++;
      }
      // Every allowed channel was verified and fully listed (paging throws otherwise).
      return { items, completeEmpty: listedChannels === allowed.length };
    },
    fetchDocument: async (item) => {
      const replies = await pages(
        client,
        server,
        'teams_list_replies',
        { ...item.channel, message_id: item.root.id },
        maxPages,
        maxReplies,
      );
      for (const reply of replies)
        if (reply.replyToId && reply.replyToId !== item.root.id)
          throw new Error('Teams reply belongs to another thread');
      replies.sort((a, b) =>
        String(a.createdDateTime || a.id).localeCompare(String(b.createdDateTime || b.id)),
      );
      const messages = [item.root, ...replies.filter((r) => !r.deletedDateTime)];
      const text = messages
        .map((m) => {
          const author =
            m.from?.user?.displayName || m.from?.application?.displayName || 'Unknown author';
          return `${author}${m.createdDateTime ? ` (${m.createdDateTime})` : ''}\n${textBody(m)}`;
        })
        .join('\n\n');
      return { text: `# ${item.title}\n\n${text}`, title: item.title, format: 'thread' };
    },
  });
  return result;
}
module.exports = { run, channels, textBody, pages, retentionReconcile };

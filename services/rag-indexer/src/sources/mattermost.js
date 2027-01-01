// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
const { GovernedMcp } = require('../mcp');
const { runConnector } = require('./connector');
const ID = /^[a-z0-9]{26}$/;
function channels(env) {
  if (env.MATTERMOST_FULL_AUDIENCE_APPROVED !== 'true')
    throw new Error('Mattermost needs full-audience approval');
  let ids;
  try {
    ids = JSON.parse(env.MATTERMOST_CHANNELS_JSON || '[]');
  } catch {
    throw new Error('invalid Mattermost channel allowlist');
  }
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 40 ||
    ids.some((id) => typeof id !== 'string' || !ID.test(id)) ||
    new Set(ids).size !== ids.length
  )
    throw new Error('Mattermost needs 1–40 exact channel ids');
  return ids;
}
function bound(raw, fallback, max) {
  const n = Number(raw || fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > max)
    throw new Error('invalid Mattermost crawl bound');
  return n;
}
async function run({ ragUrl, log = () => {}, env = process.env, mcp, fetchImpl = fetch } = {}) {
  const allowed = channels(env),
    maxPages = bound(env.MATTERMOST_MAX_PAGES, 50, 1000),
    maxThreads = bound(env.MATTERMOST_MAX_THREADS, 2000, 10000);
  const client = mcp || GovernedMcp.fromEnv(env, { fetchImpl });
  const tools = await client.listTools('mattermost');
  for (const name of ['mattermost_list_threads', 'mattermost_get_thread'])
    if (!tools.has(name)) throw new Error(`${name} is unavailable to this tenant`);
  return runConnector({
    name: 'mattermost',
    collection: 'conversations',
    ragUrl,
    env,
    log,
    fetchImpl,
    // Thread removal/retention is opt-in (MATTERMOST_RECONCILE_DELETED=true). When on,
    // reconcile only mattermost:// rows in the shared conversations collection.
    reconcile: env.MATTERMOST_RECONCILE_DELETED === 'true',
    reconcileScope: 'mattermost://',
    requireComplete: true,
    listItems: async () => {
      const items = [],
        seen = new Set();
      let listedChannels = 0;
      for (const channel of allowed) {
        for (let page = 0; ; page++) {
          if (page >= maxPages) throw new Error('Mattermost page cap reached; listing incomplete');
          const data = await client.callStructured('mattermost', 'mattermost_list_threads', {
            channel_id: channel,
            page,
          });
          if (
            !Array.isArray(data.threads) ||
            (data.next_page !== null && data.next_page !== page + 1)
          )
            throw new Error('invalid Mattermost page cursor');
          for (const thread of data.threads) {
            if (!ID.test(thread.id || '') || typeof thread.ticket !== 'string' || !thread.ticket)
              throw new Error('invalid Mattermost thread reference');
            const key = `${channel}/${thread.id}`;
            if (seen.has(key)) continue;
            let url;
            try {
              url = new URL(thread.url);
            } catch {
              throw new Error('invalid Mattermost permalink');
            }
            if (
              url.protocol !== 'https:' ||
              url.username ||
              url.password ||
              !url.pathname.endsWith(`/pl/${thread.id}`)
            )
              throw new Error('invalid Mattermost permalink');
            seen.add(key);
            items.push({
              key,
              name: thread.title || `Thread ${thread.id}`,
              title: thread.title || `Thread ${thread.id}`,
              url: url.href,
              ticket: thread.ticket,
              meta: {
                channel_id: channel,
                channel_name: thread.channel_name || '',
                root_id: thread.id,
              },
            });
            if (items.length > maxThreads)
              throw new Error('Mattermost thread cap reached; listing incomplete');
          }
          if (data.next_page === null) break;
        }
        listedChannels++;
      }
      // Every allowed channel was listed to its last page (failures throw above).
      return { items, completeEmpty: listedChannels === allowed.length };
    },
    fetchDocument: async (item) => {
      const data = await client.callStructured('mattermost', 'mattermost_get_thread', {
        channel_id: item.meta.channel_id,
        ticket: item.ticket,
      });
      if (
        data.root_id !== item.meta.root_id ||
        !Array.isArray(data.posts) ||
        !data.posts.some((p) => p.id === data.root_id)
      )
        throw new Error('incomplete Mattermost thread');
      for (const p of data.posts)
        if (
          !ID.test(p.id || '') ||
          (p.id === data.root_id ? p.root_id : p.root_id !== data.root_id)
        )
          throw new Error('unexpected Mattermost thread reply');
      const text = data.posts
        .map(
          (p) =>
            `Author: ${p.user_id || 'unknown'}${p.create_at ? `; timestamp: ${new Date(p.create_at).toISOString()}` : ''}\n${p.message || ''}`,
        )
        .join('\n\n');
      return {
        text: `# ${item.title}\n\n${text}`,
        title: item.title,
        format: 'thread',
      };
    },
  });
}
module.exports = { run, channels };

// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// SharePoint / OneDrive document libraries through the governed mcp-sharepoint server (Graph
// app-only, site allowlist enforced by the server; the Entra secret stays there, PRD 15).
//
// Crawl: sites (sharepoint_list_sites, optionally narrowed by SHAREPOINT_SITES), their drives
// (sharepoint_list_drives), then every folder breadth-first (sharepoint_list_folder) up to
// SHAREPOINT_MAX_DEPTH and SHAREPOINT_MAX_FILES. Indexable files (by extension, under the size
// cap) are downloaded with sharepoint_download_file (utf-8 text or base64) and converted by the
// same extractors as the docs bucket. Document `sharepoint://<driveId>/<itemId>`, collection
// `sharepoint`, url = the item's webUrl. When Graph supplies modified time, unchanged files
// can be skipped before download; older index rows use their last index time with a race cushion.
//
// Tool output is line-oriented text ("• <name> (file) id=<id> size=<n> mime=<m> url=<u> modified=<t>"); fields
// are matched by key so decorations the server adds around them do not break the parser.
//
// Reads carry X-Rag-Purpose: index (mcp.js), so with membership checks on the server lets the crawl read every site
// (personal OneDrive excluded); each document records its site in `acl` for retrieval-time filtering.
// Env: SHAREPOINT_SITES (comma site ids or URLs; default every site the server allows),
//      SHAREPOINT_MAX_DEPTH (6), SHAREPOINT_MAX_FILES (2000), SHAREPOINT_MAX_BYTES (20971520),
//      SHAREPOINT_COLLECTION (sharepoint), SHAREPOINT_SERVER (sharepoint) + governed MCP env
const path = require('node:path');
const { GovernedMcp } = require('../mcp');
const { runConnector } = require('./connector');
const { isIndexable, toDocument } = require('../extractors/text');

function field(line, key) {
  // File and site names are untrusted and may themselves contain `id=` or
  // `modified=`. The formatter appends the authoritative fields after the name.
  let value = null;
  for (const m of line.matchAll(new RegExp(`(?:^|\\s)${key}=(\\S+)`, 'g'))) value = m[1];
  return value;
}

function parseEntries(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const id = field(line, 'id');
    if (!id || !/^\s*[•*-]\s/.test(line)) continue;
    const head = line.replace(/^\s*[•*-]\s*/, '');
    const kind = /\((folder|file|item)\)/.exec(head);
    const name = (
      kind ? head.slice(0, kind.index) : head.slice(0, head.lastIndexOf(' id='))
    ).trim();
    out.push({
      id,
      name,
      kind: kind ? kind[1] : null,
      size: field(line, 'size') != null ? Number(field(line, 'size')) : null,
      mime: field(line, 'mime'),
      url: field(line, 'url'),
      modifiedAt: field(line, 'modified'),
      children: field(line, 'children') != null ? Number(field(line, 'children')) : null,
    });
  }
  return out;
}

function isTruncated(text) {
  return /(?:^|\n)truncated: Graph has more results than shown\b/.test(String(text || ''));
}

function parseDownload(text) {
  const t = String(text || '');
  const enc = /(?:^|\n)encoding=(utf-8|base64)\s*\n/.exec(t);
  const sep = t.indexOf('\n---\n', enc ? enc.index : 0);
  if (!enc || sep < 0)
    throw Object.assign(new Error('unexpected download format'), { reason: 'download_format' });
  const body = t.slice(sep + 5);
  if (enc[1] === 'base64') {
    const lines = body.split('\n');
    const b64 = [];
    for (const l of lines) {
      if (/^[A-Za-z0-9+/=\s]*$/.test(l)) b64.push(l.trim());
      else break;
    }
    return Buffer.from(b64.join(''), 'base64');
  }
  return Buffer.from(body, 'utf8');
}

// Retrying a read is safe; the shared MCP client must not retry arbitrary write tools.
async function readTool(
  client,
  server,
  name,
  args,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.callText(server, name, args);
    } catch (e) {
      // The gateway can close a read without a JSON-RPC result or briefly lose its upstream.
      // Only SharePoint read tools use this wrapper, so retrying cannot repeat a write.
      const transient =
        [408, 429, 500, 502, 503, 504].includes(e.status) ||
        (e.toolError && /\bHTTP (?:408|429|500|502|503|504)\b/.test(e.message)) ||
        /(?:fetch failed|empty reply|request timeout after \d+ms)$/i.test(e.message);
      if (!transient || attempt >= 4) throw e;
      await sleep(500 * 2 ** attempt);
    }
  }
}

// Graph's answer for a site that no longer exists (or does not exist yet): 404 itemNotFound on the site path.
function siteNotFound(e) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const m = String((e && e.message) || '');
  return /HTTP 404/.test(m) && /itemNotFound/.test(m) && /site could not be found/i.test(m);
}

async function run({
  ragUrl,
  log = () => {},
  env = process.env,
  mcp,
  fetchImpl = fetch,
  sleep,
} = {}) {
  const client = mcp || GovernedMcp.fromEnv(env, { fetchImpl });
  const server = env.SHAREPOINT_SERVER || 'sharepoint';
  const collection = env.SHAREPOINT_COLLECTION || 'sharepoint';
  const maxDepth = Math.max(0, Number(env.SHAREPOINT_MAX_DEPTH) || 6);
  const maxFiles = Math.max(1, Number(env.SHAREPOINT_MAX_FILES) || 2000);
  const maxBytes = Math.max(1024, Number(env.SHAREPOINT_MAX_BYTES) || 20 * 1024 * 1024);
  const wanted = String(env.SHAREPOINT_SITES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const read = (name, args) => readTool(client, server, name, args, sleep);

  const listItems = async () => {
    const siteText = await read('sharepoint_list_sites', {});
    let sites = parseEntries(siteText);
    const items = [];
    let truncated = false;
    let partial = isTruncated(siteText);
    const missingSites = new Set();
    if (wanted.length) {
      const matches = (s, w) =>
        w === s.id || (s.url && s.url.replace(/\/+$/, '') === w.replace(/\/+$/, ''));
      const selected = sites.filter((s) => wanted.some((w) => matches(s, w)));
      // A subset or a miss is useful for a scoped crawl, but cannot prove that
      // documents from every approved site are absent before reconciliation.
      if (selected.length !== sites.length || wanted.some((w) => !sites.some((s) => matches(s, w))))
        partial = true;
      sites = selected;
    }
    for (const site of sites) {
      let drives;
      try {
        const driveText = await read('sharepoint_list_drives', { site_id: site.id });
        drives = parseEntries(driveText);
        if (isTruncated(driveText)) partial = true;
      } catch (e) {
        // Graph's site search keeps listing a deleted (or not yet provisioned) site for days; its drives answer
        // 404 itemNotFound "Requested site could not be found" (Tenant D "Firm Contractors", 2026-10-19).
        // That is an absent site, not an unreadable one: the rest of the listing stays complete, and the rows
        // already indexed from it are kept (reconcile never deletes them; retrieval hides them, nobody can open
        // the site). Any other error still makes the listing partial.
        if (siteNotFound(e)) {
          missingSites.add(site.id);
          log(
            `sharepoint: site ${site.name} not found (skipped; its indexed rows kept): ${e.message}`,
          );
          continue;
        }
        partial = true;
        log(`sharepoint: drives of ${site.name}: ${e.message}`);
        continue;
      }
      for (const drive of drives) {
        const queue = [{ itemId: undefined, depth: 0, path: '' }];
        while (queue.length) {
          const { itemId, depth, path: p } = queue.shift();
          let entries;
          try {
            const folderText = await read('sharepoint_list_folder', {
              site_id: site.id,
              drive_id: drive.id,
              ...(itemId ? { item_id: itemId } : {}),
            });
            entries = parseEntries(folderText);
            if (isTruncated(folderText)) partial = true;
          } catch (e) {
            partial = true;
            log(`sharepoint: list ${site.name}/${drive.name}${p}: ${e.message}`);
            continue;
          }
          for (const it of entries) {
            if (it.kind === 'folder') {
              if (depth < maxDepth)
                queue.push({ itemId: it.id, depth: depth + 1, path: `${p}/${it.name}` });
              else truncated = true;
              continue;
            }
            if (!isIndexable(it.name)) continue;
            if (it.size != null && it.size > maxBytes) continue;
            if (items.length >= maxFiles) {
              truncated = true;
              break;
            }
            items.push({
              key: `${drive.id}/${it.id}`,
              name: `${site.name}/${drive.name}${p}/${it.name}`,
              title: path.basename(it.name, path.extname(it.name)),
              url: it.url || undefined,
              modifiedAt: it.modifiedAt || undefined,
              meta: {
                site: site.name,
                site_id: site.id,
                drive_id: drive.id,
                item_id: it.id,
                size: it.size,
                mime: it.mime,
              },
              // Who may see it is decided at retrieval from the owning site (Casey 2026-10-01: index every file,
              // enforce access elsewhere); "restricted" marks rows that need that check, unlike bucket documents.
              acl: {
                visibility: 'restricted',
                source: 'sharepoint',
                site_id: site.id,
                site_url: site.url || null,
                drive_id: drive.id,
              },
            });
          }
          if (items.length >= maxFiles) break;
        }
      }
    }
    const keep = missingSites.size
      ? // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        (doc) => missingSites.has(doc && doc.metadata && doc.metadata.site_id)
      : undefined;
    return { items, truncated, partial, ...(keep ? { keep, missing: [...missingSites] } : {}) };
  };

  return runConnector({
    name: 'sharepoint',
    collection,
    ragUrl,
    env,
    log,
    fetchImpl,
    listItems,
    fetchDocument: async (item) => {
      const text = await read('sharepoint_download_file', {
        site_id: item.meta.site_id,
        drive_id: item.meta.drive_id,
        item_id: item.meta.item_id,
      });
      const buf = parseDownload(text);
      return toDocument(item.meta && item.name ? item.name : 'file', buf);
    },
  });
}

module.exports = { run, parseEntries, parseDownload, readTool };

// tool-grant (TG01) edits. Pack personas[].tools.allow is doctrine the chart does not apply
// (gateway templates GT04). The gateway runs the MCP client's toolFilter. That list is seeded on
// first boot into overlay/mcp.local.json5 and is not rewritten later, so a grant edits the spoke's
// gateway.baseConfigOverrides.mcp.servers.<server> entry: a sibling of mcp.servers.$include, which
// wins over the overlay. Same shape as the outlook block in spokes/<slug>/values.yaml.
//
// Edits splice into the original bytes at ranges from the yaml Document (keepSourceTokens).
// Document.toString() reindents block sequences, which would rewrite a same-indent allow list
// (`allow:` and `- item` sharing a column) into the broken shape that ParserError'd agent-packs #201.

import { parse, parseDocument } from 'yaml';
import { HttpError } from './http.js';
import { parseJson5 } from './json5.js';

export const LOOPBACK_MCP = 'http://127.0.0.1:8090/mcp/';

/**
 * Added lines of a spoke toolFilter grant. `toolFilter` is camelCase; every other key
 * (server name, url, transport, include) is a lowercase slug. Fleet policies/merge-classes.yaml
 * does not match this yet: a spoke-tool-filter depth-0 hunk is this shape with a leading `+`.
 */
export const TOOL_GRANT_FILTER_LINE =
  /^\s*(?:#\s*tool-grant\b.*|(?:toolFilter|[a-z0-9-]+):(?:\s+\S.*)?|-\s+[A-Za-z0-9_]+)\s*$/;

const SERVER_RE = /^[a-z][a-z0-9-]{0,30}$/;
const BARE_RE = /^[a-z0-9][a-z0-9_]*$/;

function escRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function toolServerRe(server) {
  return new RegExp(`^${escRe(server)}(/\\*|/[-a-z0-9_]+)$`);
}

/** `server/*` covers any `server/<tool>`. A named tool does not cover the wildcard. */
export function allowCovers(allows, tool) {
  const list = Array.isArray(allows) ? allows.map(String) : [];
  const token = String(tool);
  if (list.includes(token)) return true;
  const slash = token.lastIndexOf('/');
  if (slash <= 0) return false;
  const name = token.slice(slash + 1);
  if (!name || name === '*') return false;
  return list.includes(`${token.slice(0, slash)}/*`);
}

export function bareToolName(server, tool) {
  const token = String(tool);
  if (token === `${server}/*`) return null;
  const prefix = `${server}/`;
  if (!token.startsWith(prefix)) return null;
  const name = token.slice(prefix.length);
  if (!BARE_RE.test(name)) return null;
  return name;
}

function parseDoc(text, label) {
  const doc = parseDocument(String(text || ''), { keepSourceTokens: true });
  if (doc.errors?.length) {
    const err = doc.errors[0];
    throw new HttpError(409, `tool-grant check 4 failed: ${label} YAML: ${err.message}`);
  }
  return doc;
}

function pairByKey(mapNode, key) {
  const items = mapNode?.items || [];
  return items.find((p) => p.key?.value === key) || null;
}

function applyEdits(text, edits) {
  const ordered = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  for (const edit of ordered) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

function itemPrefix(text, seqNode) {
  const items = seqNode?.srcToken?.items;
  if (!items?.length) return null;
  const last = items[items.length - 1];
  const dash = (last.start || []).find((t) => t.type === 'seq-item-ind');
  if (!dash) return null;
  const lineStart = text.lastIndexOf('\n', Math.max(0, dash.offset - 1)) + 1;
  const spaces = (last.start || []).filter((t) => t.type === 'space' && t.offset >= dash.offset);
  const space = spaces[spaces.length - 1];
  const prefixEnd = space ? space.offset + space.source.length : dash.offset + dash.source.length;
  return text.slice(lineStart, prefixEnd);
}

function appendSeqItems(text, seqNode, values) {
  if (seqNode?.srcToken?.type !== 'block-seq') {
    throw new HttpError(409, 'tool-grant check 4 failed: list is not a block sequence');
  }
  const prefix = itemPrefix(text, seqNode);
  if (prefix == null)
    throw new HttpError(409, 'tool-grant check 4 failed: list has no item to copy indent from');
  const insertAt = seqNode.range[2];
  const chunk = values.map((v) => `${prefix}${v}\n`).join('');
  return { start: insertAt, end: insertAt, text: chunk };
}

function keyIndent(text, keyNode) {
  const off = keyNode.range[0];
  const lineStart = text.lastIndexOf('\n', Math.max(0, off - 1)) + 1;
  return off - lineStart;
}

function personaAllowNode(doc, persona) {
  const personas = doc.get('personas');
  if (!personas?.items) return { persona: null, allow: null };
  const node = personas.items.find((item) => item?.get?.('id') === persona);
  if (!node) return { persona: null, allow: null };
  const allow = node.getIn?.(['tools', 'allow']) || null;
  return { persona: node, allow };
}

/**
 * Which requested tools the persona allow list does not already cover.
 * `server/*` covers `server/<tool>`.
 */
export function packAllowCoverage(text, { persona, tools, server }) {
  if (!SERVER_RE.test(String(server || '')))
    throw new HttpError(409, `tool-grant check 4 failed: tool is not for server ${server}`);
  const toolList = (Array.isArray(tools) ? tools : []).map(String);
  const serverRe = toolServerRe(server);
  for (const t of toolList) {
    if (!serverRe.test(t))
      throw new HttpError(409, `tool-grant check 4 failed: tool ${t} is not for server ${server}`);
  }
  const doc = parseDoc(text, 'pack');
  const found = personaAllowNode(doc, persona);
  if (!found.persona)
    throw new HttpError(409, `tool-grant check 4 failed: persona ${persona} not found in pack`);
  if (!found.allow?.items)
    throw new HttpError(
      409,
      `tool-grant check 4 failed: persona ${persona} has no tools.allow list`,
    );
  const allows = found.allow.toJSON().map(String);
  const missing = toolList.filter((t) => !allowCovers(allows, t));
  return { allows, missing };
}

/**
 * Add uncovered tools to one persona's tools.allow, bump the pack patch version, and add the
 * changelog comment above `version`. Copies the existing item indent (same column as `allow:`, or
 * two spaces deeper). `server/*` already present means each `server/<tool>` is already present.
 */
export function planToolGrantPackEdit(text, { persona, tools, server }) {
  const toolList = (Array.isArray(tools) ? tools : []).map(String);
  if (!toolList.length) throw new HttpError(400, 'planToolGrantPackEdit needs tools');
  const coverage = packAllowCoverage(text, { persona, tools: toolList, server });
  if (!coverage.missing.length)
    throw new HttpError(409, `tool-grant check 4 failed: tools already present on ${persona}`);
  const doc = parseDoc(text, 'pack');
  const versionPair = pairByKey(doc.contents, 'version');
  if (!versionPair?.value?.range)
    throw new HttpError(409, 'tool-grant check 4 failed: pack version: x.y.z not found');
  const fromVersion = String(versionPair.value.value ?? '');
  const ver = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(fromVersion);
  if (!ver) throw new HttpError(409, 'tool-grant check 4 failed: pack version: x.y.z not found');
  const toVersion = `${ver[1]}.${ver[2]}.${Number(ver[3]) + 1}`;
  const allow = personaAllowNode(doc, persona).allow;
  const valueSrc = text.slice(versionPair.value.range[0], versionPair.value.range[1]);
  const nextSrc = valueSrc.includes(fromVersion)
    ? valueSrc.replace(fromVersion, toVersion)
    : toVersion;
  const keyOff = versionPair.key.range[0];
  const lineStart = text.lastIndexOf('\n', Math.max(0, keyOff - 1)) + 1;
  const indent = text.slice(lineStart, keyOff);
  const note = `${indent}# ${toVersion}: tool-grant ${server} for ${persona}\n`;
  const edited = applyEdits(text, [
    { start: versionPair.value.range[0], end: versionPair.value.range[1], text: nextSrc },
    { start: lineStart, end: lineStart, text: note },
    appendSeqItems(text, allow, coverage.missing),
  ]);
  return { text: edited, fromVersion, toVersion, added: coverage.missing };
}

const PACK_HUNK_HEADER = /^@@[^@]*\+(\d+)(?:,\d+)? @@ ?(.*)$/;
const PACK_TOP_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):/;
const PACK_VERSION_LINE = /^(\s*)version:\s*['"]?([0-9]+)\.([0-9]+)\.([0-9]+)['"]?\s*$/;
const PACK_CHANGELOG_LINE =
  /^\s*#\s*([0-9]+\.[0-9]+\.[0-9]+):\s*tool-grant ([a-z][a-z0-9-]{0,30}) for ([a-z][a-z0-9-]{0,30})\s*$/;
const PACK_TOOL_LINE = /^\s*-\s+([a-z0-9][a-z0-9-]*)(\/\*|\/[-a-z0-9_]+)\s*$/;

/**
 * Depth0 tool-grant pack-allow shape (agent-packs #378): `patch` is a PR's unified
 * diff of one pack.yaml and `afterText` its head text. Qualifies when the diff is exactly one
 * persona's tools.allow additions plus the patch version bump, the changelog comment naming the
 * server and persona, and `files:` hash lines that ride along; the added tool lines must land
 * inside the named persona's tools.allow in the head text, so a grant to another persona, a deny
 * edit or any extra line does not qualify. Returns { server, persona, fromVersion, toVersion,
 * tools } or null — null keeps the change structural (a human merges it).
 */
export function depth0ToolGrantPackAllow(patch, afterText) {
  const text = String(afterText ?? '');
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') lineStarts.push(i + 1);
  }
  const removed = [];
  const added = [];
  let key = null;
  let newLine = 0;
  const lines = String(patch ?? '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') continue;
    const hunk = PACK_HUNK_HEADER.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      const ctx = PACK_TOP_KEY.exec(hunk[2] || '');
      key = ctx ? ctx[1] : null;
      continue;
    }
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('\\')) continue;
    const marker = line[0] === '+' || line[0] === '-' || line[0] === ' ' ? line[0] : '';
    if (!marker) return null;
    const body = line.slice(1).replace(/\r$/, '');
    const top = PACK_TOP_KEY.exec(body);
    if (top) key = top[1];
    if (marker === ' ') newLine += 1;
    else if (marker === '+') {
      added.push({ text: body, key, line: newLine });
      newLine += 1;
    } else removed.push({ text: body, key });
  }

  const versionRemoved = removed.filter((l) => PACK_VERSION_LINE.test(l.text));
  const versionAdded = added.filter((l) => PACK_VERSION_LINE.test(l.text));
  if (versionRemoved.length !== 1 || versionAdded.length !== 1) return null;
  const fromVer = PACK_VERSION_LINE.exec(versionRemoved[0].text);
  const toVer = PACK_VERSION_LINE.exec(versionAdded[0].text);
  if (
    fromVer[2] !== toVer[2] ||
    fromVer[3] !== toVer[3] ||
    Number(toVer[4]) !== Number(fromVer[4]) + 1
  )
    return null;
  const changelog = added.filter((l) => PACK_CHANGELOG_LINE.test(l.text));
  if (changelog.length !== 1) return null;
  const note = PACK_CHANGELOG_LINE.exec(changelog[0].text);
  const toVersion = `${toVer[2]}.${toVer[3]}.${toVer[4]}`;
  if (note[1] !== toVersion || changelog[0].line !== versionAdded[0].line - 1) return null;

  const tools = [];
  for (const l of added) {
    if (l === versionAdded[0] || l === changelog[0]) continue;
    if (l.key === 'files') continue; // a hash refresh riding along with the grant
    const tool = PACK_TOOL_LINE.exec(l.text);
    if (!tool || tool[1] !== note[2]) return null;
    tools.push({ token: `${tool[1]}${tool[2]}`, line: l.line });
  }
  if (!tools.length) return null;
  for (const l of removed) {
    if (l === versionRemoved[0] || l.key === 'files') continue;
    return null;
  }

  let doc;
  try {
    doc = parseDocument(text, { keepSourceTokens: true });
  } catch {
    return null;
  }
  if (doc.errors?.length) return null;
  const { allow } = personaAllowNode(doc, note[3]);
  if (!allow?.range) return null;
  const start = allow.range[0];
  const end = allow.range[2] ?? allow.range[1];
  for (const t of tools) {
    const off = lineStarts[t.line - 1];
    if (off == null || off < start || off >= end) return null;
  }
  return {
    server: note[2],
    persona: note[3],
    fromVersion: `${fromVer[2]}.${fromVer[3]}.${fromVer[4]}`,
    toVersion,
    tools: tools.map((t) => t.token),
  };
}

function seedServer(seed, server) {
  if (!seed || typeof seed !== 'object') return null;
  const body = seed[server];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  return body;
}

export function parseMcpSeed(text) {
  if (!text || !String(text).trim()) return {};
  try {
    return parseJson5(String(text));
  } catch (err) {
    throw new HttpError(409, `tool-grant check 4 failed: mcp seed JSON5: ${err.message}`);
  }
}

/**
 * The override block that makes the spoke's live toolFilter exactly the granted tools: url and
 * transport come from the pack seed, and the include list is only the requested names — never
 * the seed's (least privilege). Null when the seed entry is not a plain
 * url/transport/toolFilter.include server.
 */
export function expectedServerOverride(server, names, seed) {
  const body = seedServer(seed, server);
  const includeSrc = body?.toolFilter?.include;
  if (!Array.isArray(includeSrc)) return null;
  const extra = Object.keys(body).filter((k) => !['url', 'transport', 'toolFilter'].includes(k));
  if (extra.length) return null;
  const filterExtra = Object.keys(body.toolFilter || {}).filter((k) => k !== 'include');
  if (filterExtra.length) return null;
  const include = names.map(String);
  return {
    url: String(body.url || `${LOOPBACK_MCP}${server}`),
    transport: String(body.transport || 'streamable-http'),
    toolFilter: { include },
  };
}

function serverBlock(indent, server, override, persona, tools) {
  const pad = (n) => ' '.repeat(n);
  const lines = [
    `${pad(indent)}# tool-grant ${persona}: ${tools.join(', ')}. overlay/mcp.local.json5 seeds on first boot only; this entry is the live toolFilter.`,
    `${pad(indent)}${server}:`,
    `${pad(indent + 2)}url: ${override.url}`,
    `${pad(indent + 2)}transport: ${override.transport}`,
    `${pad(indent + 2)}toolFilter:`,
    `${pad(indent + 4)}include:`,
    ...override.toolFilter.include.map((name) => `${pad(indent + 6)}- ${name}`),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Add bare tool names to gateway.baseConfigOverrides.mcp.servers.<server>.toolFilter.include.
 * When that server is absent, create it from the seed's url and transport with an include of
 * exactly the requested names — the seed's include list is never copied (least privilege, fleet
 * #1312). A `server/*` request names no filter entry.
 */
export function planToolGrantFilterEdit(text, { server, tools, persona, seed }) {
  if (!SERVER_RE.test(String(server || '')))
    throw new HttpError(409, `tool-grant check 4 failed: tool is not for server ${server}`);
  const toolList = (Array.isArray(tools) ? tools : []).map(String);
  const serverRe = toolServerRe(server);
  const names = [];
  for (const t of toolList) {
    if (!serverRe.test(t))
      throw new HttpError(409, `tool-grant check 4 failed: tool ${t} is not for server ${server}`);
    const bare = bareToolName(server, t);
    if (bare && !names.includes(bare)) names.push(bare);
  }
  if (!names.length)
    throw new HttpError(
      409,
      `tool-grant check 4 failed: payload.tools must name ${server}/<tool>; ${server}/* is not a toolFilter entry`,
    );
  const doc = parseDoc(text, 'spoke values');
  const includeNode = doc.getIn([
    'gateway',
    'baseConfigOverrides',
    'mcp',
    'servers',
    server,
    'toolFilter',
    'include',
  ]);
  if (includeNode?.items) {
    const existing = includeNode.toJSON().map(String);
    const toAdd = names.filter((n) => !existing.includes(n));
    if (!toAdd.length)
      throw new HttpError(
        409,
        `tool-grant check 4 failed: tools already present on the ${server} toolFilter`,
      );
    const edited = applyEdits(text, [appendSeqItems(text, includeNode, toAdd)]);
    return { text: edited, added: toAdd, created: false, names: toAdd };
  }
  const existingServer = doc.getIn(['gateway', 'baseConfigOverrides', 'mcp', 'servers', server]);
  if (existingServer)
    throw new HttpError(
      409,
      `tool-grant check 4 failed: ${server} override has no toolFilter include list`,
    );
  const servers = doc.getIn(['gateway', 'baseConfigOverrides', 'mcp', 'servers']);
  if (!servers?.items?.length)
    throw new HttpError(
      409,
      'tool-grant check 4 failed: gateway.baseConfigOverrides.mcp.servers is not a map',
    );
  const override = expectedServerOverride(server, names, seed);
  if (!override)
    throw new HttpError(
      409,
      `tool-grant check 4 failed: ${server} has no toolFilter include in the spoke override or the pack seed; refusing to shadow the overlay entry without a seed to take url and transport from`,
    );
  const indent = keyIndent(text, servers.items[0].key);
  const block = serverBlock(indent, server, override, persona || 'persona', toolList);
  const insertAt = servers.range[2];
  const edited = applyEdits(text, [{ start: insertAt, end: insertAt, text: block }]);
  return { text: edited, added: names, created: true, names, include: override.toolFilter.include };
}

function isPlain(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function changedPaths(before, after) {
  let a;
  let b;
  try {
    a = parse(String(before));
    b = parse(String(after));
  } catch (err) {
    throw new HttpError(409, `tool-grant check 4 failed: spoke values YAML: ${err.message}`);
  }
  const paths = [];
  function rec(x, y, path) {
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (x === undefined || y === undefined || !isPlain(x) || !isPlain(y)) {
      paths.push(path || '(root)');
      return;
    }
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)]))
      rec(x[k], y[k], path ? `${path}.${k}` : k);
  }
  rec(a, b, '');
  return { paths, before: a, after: b };
}

function lineDiff(before, after) {
  const a = String(before).split('\n');
  const b = String(after).split('\n');
  if (a.length > 6000 || b.length > 6000) return null;
  const n = a.length;
  const m = b.length;
  const dp = new Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i];
    const next = dp[i + 1];
    const ai = a[i];
    for (let j = m - 1; j >= 0; j--)
      // biome-ignore lint/complexity/useMathMinMax: ternary is the existing numeric selection
      row[j] = ai === b[j] ? next[j + 1] + 1 : next[j] >= row[j + 1] ? next[j] : row[j + 1];
  }
  const removed = [];
  const added = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      removed.push(a[i]);
      i++;
    } else {
      added.push(b[j]);
      j++;
    }
  }
  while (i < n) removed.push(a[i++]);
  while (j < m) added.push(b[j++]);
  return { removed, added };
}

/**
 * A qualifying spoke diff only adds this server's toolFilter include names, or creates the
 * baseConfigOverrides server block from the seed's url/transport with exactly those names.
 * Anything else is needs-human.
 */
export function assessToolGrantFilterDiff(before, after, { server, tools, seed } = {}) {
  const refuse = (reason) => ({ ok: false, disposition: 'needs-human', reason });
  if (!SERVER_RE.test(String(server || ''))) return refuse('server is required');
  const names = [];
  for (const t of Array.isArray(tools) ? tools.map(String) : []) {
    const bare = bareToolName(server, t);
    if (bare && !names.includes(bare)) names.push(bare);
  }
  if (!names.length) return refuse('no named tool to add');
  let shape;
  try {
    shape = changedPaths(before, after);
  } catch (err) {
    return refuse(err.message.replace(/^tool-grant check 4 failed: /, ''));
  }
  const root = `gateway.baseConfigOverrides.mcp.servers.${server}`;
  const includePath = `${root}.toolFilter.include`;
  const beforeServer = shape.before?.gateway?.baseConfigOverrides?.mcp?.servers?.[server];
  const afterServer = shape.after?.gateway?.baseConfigOverrides?.mcp?.servers?.[server];
  if (!beforeServer) {
    if (shape.paths.length !== 1 || shape.paths[0] !== root) return refuse('extra line');
    const expected = expectedServerOverride(server, names, seed);
    if (!expected || JSON.stringify(afterServer) !== JSON.stringify(expected))
      return refuse('extra line');
    if (!names.every((n) => expected.toolFilter.include.includes(n)))
      return refuse('no tool filter line added');
  } else {
    if (shape.paths.length !== 1 || shape.paths[0] !== includePath) return refuse('extra line');
    const prev = beforeServer?.toolFilter?.include;
    const next = afterServer?.toolFilter?.include;
    if (!Array.isArray(prev) || !Array.isArray(next)) return refuse('extra line');
    const prefix = next.slice(0, prev.length).map(String);
    const suffix = next.slice(prev.length).map(String);
    if (
      JSON.stringify(prefix) !== JSON.stringify(prev.map(String)) ||
      JSON.stringify(suffix) !== JSON.stringify(names)
    )
      return refuse('extra line');
  }
  const diff = lineDiff(before, after);
  if (!diff) return refuse('spoke values diff is too large to classify');
  if (diff.removed.some((line) => line.trim())) return refuse('extra line');
  const added = diff.added.filter((line) => line.trim());
  if (!added.length) return refuse('no tool filter line added');
  if (!added.every((line) => TOOL_GRANT_FILTER_LINE.test(line))) return refuse('extra line');
  return { ok: true, created: !beforeServer, tools: names };
}

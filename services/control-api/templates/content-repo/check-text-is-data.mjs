#!/usr/bin/env node
// Axle content-repo text-is-data check (Spoke Build Lane L212, PL F17).
// Source of truth: services/control-api/templates/content-repo/check-text-is-data.mjs.
//
// Inspects a git commit range (--base / --head) or unified diff (--diff) and lists
// every newly added:
//   1. Outbound URL and external host (http/https/ws/wss and protocol-relative //host.tld)
//   2. Referenced dataset (Pulse dashboard dataSource.ref, embed/kiosk datasets, YAML/API refs)
//   3. Message recipient, email address, or webhook URL
//
// When a diff introduces any new item not present in the base version (and not in an explicit
// allowlist), emits a machine-readable report naming every added URL, host, dataset, and
// recipient, marks auto-merge blocked (requiresTenantApprover: true), and exits non-zero (1).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TEXT_IS_DATA_SCHEMA = 'axle.text-is-data.v1';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SCHEME_URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>`)\]}]+/gi;
const PROTO_REL_URL_RE =
  /(?<![A-Za-z0-9:/])\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::\d{1,5})?(?:\/[^\s"'<>`)\]}]*)?/gi;
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])(?:mailto:)?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?![A-Za-z0-9.-])/gi;
const WEBHOOK_HOST_OR_PATH_RE =
  /(?:^|\.)(?:hooks\.slack\.com|webhook\.office\.com)$|\/(?:api\/webhooks|webhooks?|hooks)\//i;
const DATASET_API_RE = /\/api\/datasets\/([a-z0-9][a-z0-9-]{0,63})(?=[^a-z0-9-]|$)/g;
const JSON_REF_RE = /"ref"\s*:\s*"([a-z0-9][a-z0-9-]{0,63})"/g;
const JSON_DATASETS_RE = /"datasets"\s*:\s*\[([^\]]*)\]/g;
const YAML_DATASET_RE = /^\s*dataset\s*:\s*["']?([a-z0-9][a-z0-9-]{0,63})["']?\s*(?:#.*)?$/gm;
const YAML_DATASETS_INLINE_RE = /^\s*datasets\s*:\s*\[([^\]]*)\]/gm;
const YAML_RECIPIENT_LINE_RE =
  /^\s*(?:to|cc|bcc|recipient|recipients|notify|webhook|webhook_url|webhookUrl)\s*:\s*(.+)$/gim;
const JSON_RECIPIENT_KV_RE =
  /"(?:to|cc|bcc|recipient|recipients|notify|webhook|webhook_url|webhookUrl)"\s*:\s*("([^"]+)"|\[([^\]]*)\])/gi;

function stripUnquotedYamlComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function cleanUrlTrailing(raw) {
  let u = String(raw || '').trim();
  while (u.length > 0 && /[.,;:!?'"`>)\]}]$/.test(u)) {
    u = u.slice(0, -1);
  }
  return u;
}

function parseUrlHost(rawUrl) {
  const cleaned = cleanUrlTrailing(rawUrl);
  const parseable = cleaned.startsWith('//') ? `https:${cleaned}` : cleaned;
  try {
    const parsed = new URL(parseable);
    const host = parsed.hostname.toLowerCase();
    if (!host) return null;
    return { url: cleaned, host, pathname: parsed.pathname || '' };
  } catch {
    return null;
  }
}

function isWebhookUrl(parsed) {
  return WEBHOOK_HOST_OR_PATH_RE.test(parsed.host) || WEBHOOK_HOST_OR_PATH_RE.test(parsed.pathname);
}

function matchesHostAllowlist(host, allowedHosts) {
  const h = host.toLowerCase();
  for (const pattern of allowedHosts) {
    const p = String(pattern || '')
      .trim()
      .toLowerCase();
    if (!p) continue;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1); // .example.com
      if (h.endsWith(suffix) && h.length > suffix.length) return true;
    } else if (h === p) {
      return true;
    }
  }
  return false;
}

function walkJsonForDatasets(node, datasets) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkJsonForDatasets(item, datasets);
    return;
  }
  if (
    node.dataSource &&
    typeof node.dataSource === 'object' &&
    typeof node.dataSource.ref === 'string' &&
    SLUG_RE.test(node.dataSource.ref)
  ) {
    datasets.add(node.dataSource.ref);
  }
  if (Array.isArray(node.datasets)) {
    for (const ds of node.datasets) {
      if (typeof ds === 'string' && SLUG_RE.test(ds)) datasets.add(ds);
    }
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') walkJsonForDatasets(val, datasets);
  }
}

function extractRecipientTokens(rawValue, recipients) {
  const cleaned = stripUnquotedYamlComment(String(rawValue || ''));
  if (!cleaned) return;
  const parts = cleaned
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((s) =>
      s
        .trim()
        .replace(/^["']|["']$/g, '')
        .trim(),
    )
    .filter(Boolean);
  for (const token of parts) {
    if (/^mailto:/i.test(token)) {
      const email = token.slice(7).trim().toLowerCase();
      if (email) recipients.add(`email:${email}`);
    } else if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(token)) {
      recipients.add(`email:${token.toLowerCase()}`);
    } else if (/^https?:\/\//i.test(token)) {
      const parsed = parseUrlHost(token);
      if (parsed) recipients.add(`webhook:${parsed.url}`);
    } else if (/^[#@][A-Za-z0-9._/-]{1,80}$/.test(token)) {
      recipients.add(`target:${token}`);
    }
  }
}

/**
 * Extract outbound URLs/hosts, referenced datasets, and recipients/emails/webhooks from text.
 */
export function extractEntities(text, filename = '') {
  const src = String(text || '');
  const urls = new Map(); // normalizedUrl -> host
  const datasets = new Set();
  const recipients = new Set();

  for (const m of src.matchAll(SCHEME_URL_RE)) {
    const parsed = parseUrlHost(m[0]);
    if (!parsed) continue;
    urls.set(parsed.url, parsed.host);
    if (isWebhookUrl(parsed)) recipients.add(`webhook:${parsed.url}`);
  }

  for (const m of src.matchAll(PROTO_REL_URL_RE)) {
    const hostPart = m[1];
    // Require a realistic TLD (>=2 letters) to avoid matching file paths or version strings.
    if (!/\.[a-z]{2,}$/i.test(hostPart)) continue;
    const parsed = parseUrlHost(m[0]);
    if (!parsed) continue;
    urls.set(parsed.url, parsed.host);
    if (isWebhookUrl(parsed)) recipients.add(`webhook:${parsed.url}`);
  }

  for (const m of src.matchAll(EMAIL_RE)) {
    recipients.add(`email:${m[1].toLowerCase()}`);
  }

  for (const m of src.matchAll(YAML_RECIPIENT_LINE_RE)) {
    extractRecipientTokens(m[1], recipients);
  }
  for (const m of src.matchAll(JSON_RECIPIENT_KV_RE)) {
    extractRecipientTokens(m[2] ?? m[3] ?? '', recipients);
  }

  let parsedJson = false;
  if (filename.endsWith('.json') || src.trimStart().startsWith('{')) {
    try {
      const obj = JSON.parse(src);
      walkJsonForDatasets(obj, datasets);
      parsedJson = true;
    } catch {
      // Partial diff hunk or non-JSON; fall through to regex extractors.
    }
  }

  if (!parsedJson) {
    for (const m of src.matchAll(JSON_REF_RE)) {
      if (SLUG_RE.test(m[1])) datasets.add(m[1]);
    }
    for (const m of src.matchAll(JSON_DATASETS_RE)) {
      for (const item of m[1].matchAll(/"([a-z0-9][a-z0-9-]{0,63})"/g)) {
        datasets.add(item[1]);
      }
    }
  }

  for (const m of src.matchAll(DATASET_API_RE)) datasets.add(m[1]);
  for (const m of src.matchAll(YAML_DATASET_RE)) datasets.add(m[1]);
  for (const m of src.matchAll(YAML_DATASETS_INLINE_RE)) {
    for (const item of m[1].split(',')) {
      const slug = item.trim().replace(/^["']|["']$/g, '');
      if (SLUG_RE.test(slug)) datasets.add(slug);
    }
  }

  // Handle YAML block-list items under `datasets:` or recipient keys (`to:`, `recipients:`, `notify:`, etc.).
  let blockKind = null;
  let blockIndent = -1;
  for (const rawLine of src.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.match(/^ */)[0].length;
    if (blockKind !== null && indent <= blockIndent) {
      blockKind = null;
      blockIndent = -1;
    }
    if (/^\s*datasets\s*:\s*(?:#.*)?$/.test(rawLine)) {
      blockKind = 'datasets';
      blockIndent = indent;
      continue;
    }
    if (/^\s*(?:to|cc|bcc|recipient|recipients|notify)\s*:\s*(?:#.*)?$/i.test(rawLine)) {
      blockKind = 'recipients';
      blockIndent = indent;
      continue;
    }
    if (blockKind === 'datasets') {
      const item = /^\s*-\s+["']?([a-z0-9][a-z0-9-]{0,63})["']?\s*(?:#.*)?$/.exec(rawLine);
      if (item) datasets.add(item[1]);
    } else if (blockKind === 'recipients') {
      const item = /^\s*-\s+(.+)$/.exec(rawLine);
      if (item) extractRecipientTokens(item[1], recipients);
    }
  }

  return { urls, datasets, recipients };
}

function recipientParts(tagged) {
  const idx = tagged.indexOf(':');
  return { kind: tagged.slice(0, idx), value: tagged.slice(idx + 1) };
}

function buildReport({ addedUrlFiles, addedDatasetFiles, addedRecipientFiles }) {
  const urls = [...addedUrlFiles.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([url, info]) => ({
      url,
      host: info.host,
      files: [...info.files].sort(),
    }));
  const hosts = [...new Set(urls.map((u) => u.host))].sort();
  const datasets = [...addedDatasetFiles.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dataset, files]) => ({ dataset, files: [...files].sort() }));
  const recipients = [...addedRecipientFiles.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([tagged, files]) => {
      const { kind, value } = recipientParts(tagged);
      return { kind, value, files: [...files].sort() };
    });

  const blocked = urls.length > 0 || datasets.length > 0 || recipients.length > 0;
  return {
    schema: TEXT_IS_DATA_SCHEMA,
    ok: !blocked,
    autoMergeBlocked: blocked,
    requiresTenantApprover: blocked,
    summary: {
      addedUrls: urls.length,
      addedHosts: hosts.length,
      addedDatasets: datasets.length,
      addedRecipients: recipients.length,
    },
    added: {
      urls,
      hosts,
      datasets,
      recipients,
    },
  };
}

/**
 * Compare base file contents vs head file contents for changed paths.
 * Only entities newly present in `headFiles[path]` compared to `baseFiles[path]` are reported.
 */
export function analyzeFileSets({
  baseFiles = {},
  headFiles = {},
  allowedHosts = [],
  allowedDatasets = [],
  allowedRecipients = [],
} = {}) {
  const allowDatasetSet = new Set(allowedDatasets.map((s) => String(s).trim()));
  const allowRecipientSet = new Set(allowedRecipients.map((s) => String(s).trim().toLowerCase()));

  const addedUrlFiles = new Map();
  const addedDatasetFiles = new Map();
  const addedRecipientFiles = new Map();

  const allPaths = [...new Set([...Object.keys(baseFiles), ...Object.keys(headFiles)])].sort();
  for (const file of allPaths) {
    const baseText = baseFiles[file] ?? '';
    const headText = headFiles[file] ?? '';
    if (!headText) continue;

    const baseEnt = extractEntities(baseText, file);
    const headEnt = extractEntities(headText, file);

    for (const [url, host] of headEnt.urls.entries()) {
      if (baseEnt.urls.has(url)) continue;
      if (matchesHostAllowlist(host, allowedHosts)) continue;
      if (!addedUrlFiles.has(url)) addedUrlFiles.set(url, { host, files: new Set() });
      addedUrlFiles.get(url).files.add(file);
    }

    for (const ds of headEnt.datasets) {
      if (baseEnt.datasets.has(ds)) continue;
      if (allowDatasetSet.has(ds)) continue;
      if (!addedDatasetFiles.has(ds)) addedDatasetFiles.set(ds, new Set());
      addedDatasetFiles.get(ds).add(file);
    }

    for (const rec of headEnt.recipients) {
      if (baseEnt.recipients.has(rec)) continue;
      const { value } = recipientParts(rec);
      if (allowRecipientSet.has(value.toLowerCase()) || allowRecipientSet.has(rec.toLowerCase())) {
        continue;
      }
      if (!addedRecipientFiles.has(rec)) addedRecipientFiles.set(rec, new Set());
      addedRecipientFiles.get(rec).add(file);
    }
  }

  return buildReport({ addedUrlFiles, addedDatasetFiles, addedRecipientFiles });
}

/**
 * Parse a unified git diff and detect newly added URLs/hosts, datasets, and recipients.
 */
export function analyzeUnifiedDiff(
  diffText,
  { allowedHosts = [], allowedDatasets = [], allowedRecipients = [] } = {},
) {
  const baseFiles = {};
  const headFiles = {};
  let currentFile = '<diff>';

  for (const line of String(diffText || '').split(/\r?\n/)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      currentFile = header[2];
      continue;
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6);
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@ ')) continue;
    if (line.startsWith('+')) {
      headFiles[currentFile] = `${headFiles[currentFile] || ''}${line.slice(1)}\n`;
    } else if (line.startsWith('-')) {
      baseFiles[currentFile] = `${baseFiles[currentFile] || ''}${line.slice(1)}\n`;
    }
  }

  return analyzeFileSets({
    baseFiles,
    headFiles,
    allowedHosts,
    allowedDatasets,
    allowedRecipients,
  });
}

function gitShowOrEmpty(root, ref, file) {
  try {
    return execFileSync('git', ['show', `${ref}:${file}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

/**
 * Inspect all changed files in a git commit range (`base..head`).
 */
export function checkGitRange({
  root = process.cwd(),
  base,
  head = 'HEAD',
  allowedHosts = [],
  allowedDatasets = [],
  allowedRecipients = [],
} = {}) {
  if (!base) throw new Error('--base ref is required when inspecting a git range');
  const raw = execFileSync('git', ['diff', '--name-status', '-z', base, head], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 10 * 1024 * 1024,
  });

  const tokens = raw.split('\0').filter((t) => t.length > 0);
  const baseFiles = {};
  const headFiles = {};

  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      baseFiles[newPath] = gitShowOrEmpty(root, base, oldPath);
      headFiles[newPath] = gitShowOrEmpty(root, head, newPath);
    } else if (status === 'D') {
      const path = tokens[i++];
      baseFiles[path] = gitShowOrEmpty(root, base, path);
      headFiles[path] = '';
    } else if (status === 'A') {
      const path = tokens[i++];
      baseFiles[path] = '';
      headFiles[path] = gitShowOrEmpty(root, head, path);
    } else {
      const path = tokens[i++];
      baseFiles[path] = gitShowOrEmpty(root, base, path);
      headFiles[path] = gitShowOrEmpty(root, head, path);
    }
  }

  return analyzeFileSets({
    baseFiles,
    headFiles,
    allowedHosts,
    allowedDatasets,
    allowedRecipients,
  });
}

function splitEnvList(val) {
  return String(val || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseCliArgs(argv) {
  const opts = {
    root: process.cwd(),
    base: '',
    head: 'HEAD',
    diff: '',
    json: false,
    allowedHosts: splitEnvList(process.env.TEXT_IS_DATA_ALLOWED_HOSTS),
    allowedDatasets: splitEnvList(process.env.TEXT_IS_DATA_ALLOWED_DATASETS),
    allowedRecipients: splitEnvList(process.env.TEXT_IS_DATA_ALLOWED_RECIPIENTS),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = resolve(argv[++i] || '');
    else if (a === '--base') opts.base = argv[++i] || '';
    else if (a === '--head') opts.head = argv[++i] || '';
    else if (a === '--diff') opts.diff = argv[++i] || '';
    else if (a === '--allow-host') opts.allowedHosts.push(argv[++i] || '');
    else if (a === '--allow-dataset') opts.allowedDatasets.push(argv[++i] || '');
    else if (a === '--allow-recipient') opts.allowedRecipients.push(argv[++i] || '');
    else if (a === '--json') opts.json = true;
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

const isDirect =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirect) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    let report;
    if (opts.diff) {
      const diffText =
        opts.diff === '-' ? readFileSync(0, 'utf8') : readFileSync(resolve(opts.diff), 'utf8');
      report = analyzeUnifiedDiff(diffText, opts);
    } else if (opts.base) {
      report = checkGitRange(opts);
    } else {
      console.error(
        'usage: check-text-is-data.mjs (--base <ref> [--head <ref>] | --diff <file|->) [--root <dir>] [--allow-host <host>] [--allow-dataset <slug>] [--allow-recipient <val>] [--json]',
      );
      process.exit(2);
    }

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.ok) {
      console.log('text-is-data ok: no new outbound URLs, datasets, or recipients added');
    } else {
      for (const item of report.added.urls) {
        for (const f of item.files) {
          console.error(
            `::error file=${f}::text-is-data (F17): new outbound URL ${item.url} (host ${item.host}) blocks auto-merge and requires tenant approver`,
          );
        }
      }
      for (const item of report.added.datasets) {
        for (const f of item.files) {
          console.error(
            `::error file=${f}::text-is-data (F17): new dataset reference "${item.dataset}" blocks auto-merge and requires tenant approver`,
          );
        }
      }
      for (const item of report.added.recipients) {
        for (const f of item.files) {
          console.error(
            `::error file=${f}::text-is-data (F17): new ${item.kind} recipient "${item.value}" blocks auto-merge and requires tenant approver`,
          );
        }
      }
      console.log(JSON.stringify(report, null, 2));
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error(`::error::text-is-data failed: ${err.message}`);
    process.exit(2);
  }
}

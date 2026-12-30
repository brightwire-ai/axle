#!/usr/bin/env node
// One-shot Planka migration (issue #84):
//   - Project board review list: "Human Review" -> "Admin Review" (in-place PATCH)
//   - Optional (--rename-labels): Queue label "needs-human" -> "needs-admin" (in-place PATCH)
//   - Optional (--include-hub-tickets): Hub tickets decision list -> "Needs Admin"
//
// Invariants:
// - Dry-run is the default; zero writes occur unless --apply is passed.
// - In-place PATCH keeps list/label ids, cards, history, and active claims.
// - Mixed boards HOLD; never merge or delete a list, label, or card.
// - Archived boards are skipped unless --include-archived.
// - Label rename is off unless --rename-labels is passed.
// - --apply writes a manifest of every renamed id and previous name.
// - An existing manifest is never overwritten; a no-op apply writes no manifest.
// - A partial failure still writes the renames that already succeeded.
// - --rollback <manifest> restores previous names in place and is idempotent.
// - --rollback is a dry-run unless --apply is also passed.
// - --dry-run and --apply together are refused.
// - A second --apply or --rollback writes nothing.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  normalizeListName,
  REVIEW_LIST_CANONICAL,
  resolveReviewLists,
  reviewListMigrationPlan,
} from '../../services/control-api/src/review-list-compat.js';

const ARCHIVED_BOARD_RE = /^\[ARCHIVED\b/i;
const NEEDS_ADMIN_LABEL = 'needs-admin';
const ADMIN_LABEL_NORMS = new Set(['needs-admin', 'needs admin']);
const LEGACY_LABEL_NORMS = new Set(['needs-human', 'needs human']);
const HUB_TICKETS_CANONICAL = 'Needs Admin';
const HUB_TICKETS_CANONICAL_NORM = 'needs admin';
const HUB_TICKETS_LEGACY_NORMS = new Set(['needs human', 'human review']);
const DEFAULT_MANIFEST = 'planka-admin-review-manifest.json';

export function isArchivedBoard(board) {
  return ARCHIVED_BOARD_RE.test(String(board?.name || '').trim());
}

export function isHubTicketsBoard(board) {
  return normalizeListName(board?.name) === 'hub tickets';
}

function activeListsOf(boardDoc) {
  const lists = Array.isArray(boardDoc?.included?.lists)
    ? boardDoc.included.lists
    : Array.isArray(boardDoc?.lists)
      ? boardDoc.lists
      : [];
  return lists.filter((l) => l && (!l.type || String(l.type).toLowerCase() === 'active'));
}

function labelsOf(boardDoc) {
  if (Array.isArray(boardDoc?.included?.labels)) return boardDoc.included.labels;
  if (Array.isArray(boardDoc?.labels)) return boardDoc.labels;
  return [];
}

function cardsOf(boardDoc) {
  if (Array.isArray(boardDoc?.included?.cards)) return boardDoc.included.cards;
  if (Array.isArray(boardDoc?.cards)) return boardDoc.cards;
  return [];
}

function cardCountByList(cards) {
  const counts = {};
  for (const c of cards) {
    if (!c || c.listId == null) continue;
    const key = String(c.listId);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function planHubTicketsList(activeLists, cards) {
  const canonical = activeLists.filter(
    (l) => normalizeListName(l.name) === HUB_TICKETS_CANONICAL_NORM,
  );
  const legacy = activeLists.filter((l) => HUB_TICKETS_LEGACY_NORMS.has(normalizeListName(l.name)));
  const total = canonical.length + legacy.length;
  const counts = cardCountByList(cards);
  if (total === 0) {
    return { status: 'not_applicable', action: 'none', writes: [], warnings: [], preservedIds: [] };
  }
  if (canonical.length === 1 && legacy.length === 0) {
    return {
      status: 'already_canonical',
      action: 'none',
      writes: [],
      warnings: [],
      preservedIds: [String(canonical[0].id)],
    };
  }
  if (canonical.length === 0 && legacy.length === 1) {
    const target = legacy[0];
    return {
      status: 'rename_in_place',
      action: 'rename-in-place',
      writes: [
        {
          kind: 'rename_list',
          method: 'PATCH',
          path: `/api/lists/${encodeURIComponent(String(target.id))}`,
          listId: String(target.id),
          fromName: String(target.name),
          toName: HUB_TICKETS_CANONICAL,
          body: { name: HUB_TICKETS_CANONICAL },
        },
      ],
      warnings: [],
      preservedIds: [String(target.id)],
    };
  }
  const all = [...canonical, ...legacy];
  return {
    status: 'hold_mixed',
    action: 'hold-mixed',
    writes: [],
    warnings: [
      `Hub tickets board has multiple decision lists (${all
        .map((l) => `${l.name} [id=${l.id}, cards=${counts[String(l.id)] || 0}]`)
        .join(', ')}); holding without automatic merge or delete`,
    ],
    preservedIds: all.map((l) => String(l.id)),
  };
}

function planProjectList(activeLists, cards, knownIds = []) {
  const resolution = resolveReviewLists(activeLists, { knownIds });
  const plan = reviewListMigrationPlan(activeLists, { knownIds });
  const counts = cardCountByList(cards);
  if (plan.state === 'admin') {
    return {
      status: 'already_canonical',
      action: 'none',
      writes: [],
      warnings: [],
      preservedIds: plan.keepIds.map(String),
    };
  }
  if (plan.state === 'legacy') {
    const target = resolution.lists[0];
    return {
      status: 'rename_in_place',
      action: 'rename-in-place',
      writes: [
        {
          kind: 'rename_list',
          method: 'PATCH',
          path: `/api/lists/${encodeURIComponent(String(target.id))}`,
          listId: String(target.id),
          fromName: String(target.name),
          toName: REVIEW_LIST_CANONICAL,
          body: { name: REVIEW_LIST_CANONICAL },
        },
      ],
      warnings: [],
      preservedIds: [String(target.id)],
    };
  }
  if (plan.state === 'mixed') {
    return {
      status: 'hold_mixed',
      action: 'hold-mixed',
      writes: [],
      warnings: [
        `Mixed review lists (${resolution.lists
          .map((l) => `${l.name} [id=${l.id}, cards=${counts[String(l.id)] || 0}]`)
          .join(', ')}); holding without automatic merge or delete`,
      ],
      preservedIds: plan.keepIds.map(String),
    };
  }
  return {
    status: 'not_applicable',
    action: 'none',
    writes: [],
    warnings: [],
    preservedIds: [],
  };
}

function planLabels(labels) {
  const adminLabels = labels.filter((l) => l && ADMIN_LABEL_NORMS.has(normalizeListName(l.name)));
  const legacyLabels = labels.filter((l) => l && LEGACY_LABEL_NORMS.has(normalizeListName(l.name)));

  if (adminLabels.length === 0 && legacyLabels.length === 0) {
    return { status: 'not_applicable', action: 'none', writes: [], warnings: [], preservedIds: [] };
  }
  if (adminLabels.length === 1 && legacyLabels.length === 0) {
    const canonical = adminLabels[0];
    if (String(canonical.name) === NEEDS_ADMIN_LABEL) {
      return {
        status: 'already_canonical',
        action: 'none',
        writes: [],
        warnings: [],
        preservedIds: [String(canonical.id)],
      };
    }
    return {
      status: 'rename_in_place',
      action: 'rename-in-place',
      writes: [
        {
          kind: 'rename_label',
          method: 'PATCH',
          path: `/api/labels/${encodeURIComponent(String(canonical.id))}`,
          labelId: String(canonical.id),
          fromName: String(canonical.name),
          toName: NEEDS_ADMIN_LABEL,
          body: { name: NEEDS_ADMIN_LABEL },
        },
      ],
      warnings: [],
      preservedIds: [String(canonical.id)],
    };
  }
  if (adminLabels.length === 0 && legacyLabels.length === 1) {
    const legacy = legacyLabels[0];
    return {
      status: 'rename_in_place',
      action: 'rename-in-place',
      writes: [
        {
          kind: 'rename_label',
          method: 'PATCH',
          path: `/api/labels/${encodeURIComponent(String(legacy.id))}`,
          labelId: String(legacy.id),
          fromName: String(legacy.name),
          toName: NEEDS_ADMIN_LABEL,
          body: { name: NEEDS_ADMIN_LABEL },
        },
      ],
      warnings: [],
      preservedIds: [String(legacy.id)],
    };
  }

  const all = [...adminLabels, ...legacyLabels];
  return {
    status: 'hold_mixed_labels',
    action: 'hold-mixed-labels',
    writes: [],
    warnings: [
      `Mixed labels (${all.map((l) => `${l.name} [id=${l.id}]`).join(', ')}); holding without automatic merge or delete`,
    ],
    preservedIds: all.map((l) => String(l.id)),
  };
}

/** Pure planner for one Planka board document. Performs zero I/O. */
export function planBoardMigration(
  boardDoc,
  {
    includeHubTickets = false,
    includeArchived = false,
    renameLabels = false,
    knownListIds = [],
  } = {},
) {
  const board =
    boardDoc?.item && typeof boardDoc.item === 'object' ? boardDoc.item : boardDoc || {};
  const boardId = String(board.id ?? '');
  const boardName = String(board.name ?? '');

  if (isArchivedBoard(board) && !includeArchived) {
    return {
      boardId,
      boardName,
      skipped: true,
      skipReason: 'archived',
      listPlan: {
        status: 'skipped_archived',
        action: 'none',
        writes: [],
        warnings: [],
        preservedIds: [],
      },
      labelPlan: {
        status: 'skipped_archived',
        action: 'none',
        writes: [],
        warnings: [],
        preservedIds: [],
      },
      writes: [],
      warnings: [],
    };
  }

  const activeLists = activeListsOf(boardDoc);
  const labels = labelsOf(boardDoc);
  const cards = cardsOf(boardDoc);

  let listPlan;
  if (isHubTicketsBoard(board)) {
    listPlan = includeHubTickets
      ? planHubTicketsList(activeLists, cards)
      : {
          status: 'skipped_hub_tickets',
          action: 'none',
          writes: [],
          warnings: [],
          preservedIds: [],
        };
  } else {
    listPlan = planProjectList(activeLists, cards, knownListIds);
  }

  const labelPlan = renameLabels
    ? planLabels(labels)
    : {
        status: 'skipped_labels',
        action: 'none',
        writes: [],
        warnings: [],
        preservedIds: [],
      };
  return {
    boardId,
    boardName,
    skipped: false,
    skipReason: null,
    listPlan,
    labelPlan,
    writes: [...listPlan.writes, ...labelPlan.writes],
    warnings: [...listPlan.warnings, ...labelPlan.warnings],
  };
}

export function createPlankaHttpClient({ baseUrl, apiKey = '', token = '', fetchImpl = fetch }) {
  const root = String(baseUrl || '').replace(/\/+$/, '');
  if (!root) throw new Error('PLANKA_URL (or --planka-url) is required');
  if (!apiKey && !token) {
    throw new Error('PLANKA_API_KEY (or --api-key) or PLANKA_TOKEN (or --token) is required');
  }
  const authHeaders = apiKey ? { 'x-api-key': apiKey } : { authorization: `Bearer ${token}` };

  async function request(method, path, body) {
    const res = await fetchImpl(`${root}${path}`, {
      method,
      headers: {
        ...authHeaders,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Planka ${method} ${path} failed (${res.status}): ${text.slice(0, 200)}`);
    }
    return text ? JSON.parse(text) : null;
  }

  return {
    listProjects: () => request('GET', '/api/projects'),
    getBoard: (boardId) => request('GET', `/api/boards/${encodeURIComponent(String(boardId))}`),
    renameList: (listId, name) =>
      request('PATCH', `/api/lists/${encodeURIComponent(String(listId))}`, { name }),
    renameLabel: (labelId, name) =>
      request('PATCH', `/api/labels/${encodeURIComponent(String(labelId))}`, { name }),
  };
}

export function chooseManifestPath(
  requestedPath,
  { exists = existsSync, now = () => new Date() } = {},
) {
  const path = requestedPath || DEFAULT_MANIFEST;
  if (!exists(path)) return path;
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  return path.endsWith('.json') ? `${path.slice(0, -5)}.${stamp}.json` : `${path}.${stamp}.json`;
}

function persistManifest(path, manifest) {
  if (!path) return false;
  if (!Array.isArray(manifest?.renames) || manifest.renames.length === 0) return false;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return true;
}

function currentName(boardDoc, entry) {
  if (entry.kind === 'rename_list' || entry.kind === 'list') {
    const lists = activeListsOf(boardDoc);
    const hit = lists.find((l) => String(l.id) === String(entry.listId || entry.id));
    return hit ? String(hit.name) : null;
  }
  const labels = labelsOf(boardDoc);
  const hit = labels.find((l) => String(l.id) === String(entry.labelId || entry.id));
  return hit ? String(hit.name) : null;
}

export async function migratePlanka({
  client,
  dryRun = true,
  includeHubTickets = false,
  includeArchived = false,
  renameLabels = false,
  projects = [],
  knownListIdsByBoard = {},
  manifestPath = '',
} = {}) {
  if (!client) throw new Error('client is required');
  const allowProjects = new Set(
    (Array.isArray(projects) ? projects : []).map((p) => normalizeListName(p)).filter(Boolean),
  );
  const projectsDoc = await client.listProjects();
  const projectMap = new Map();
  for (const item of Array.isArray(projectsDoc?.items) ? projectsDoc.items : []) {
    if (!item?.id) continue;
    if (allowProjects.size > 0 && !allowProjects.has(normalizeListName(item.name))) continue;
    projectMap.set(String(item.id), { id: String(item.id), name: String(item.name || '') });
  }
  const boards = (
    Array.isArray(projectsDoc?.included?.boards) ? projectsDoc.included.boards : []
  ).filter((b) => b?.id && projectMap.has(String(b.projectId || '')));

  const reportBoards = [];
  const manifestRenames = [];
  const chosenManifestPath = !dryRun && manifestPath ? chooseManifestPath(manifestPath) : '';
  let writtenManifestPath = null;
  const manifestDoc = () => ({
    version: 1,
    appliedAt: dryRun ? null : new Date().toISOString(),
    renameLabels,
    renames: dryRun ? [] : manifestRenames,
  });
  const persistChosenManifest = () => {
    if (persistManifest(chosenManifestPath, manifestDoc()))
      writtenManifestPath = chosenManifestPath;
  };
  let totalWritesPlanned = 0;
  let totalWritesExecuted = 0;
  const counts = {
    archivedSkipped: 0,
    listsAlreadyCanonical: 0,
    listsRenamed: 0,
    listsHeldMixed: 0,
    labelsAlreadyCanonical: 0,
    labelsRenamed: 0,
    labelsHeldMixed: 0,
  };

  try {
    for (const boardSummary of boards) {
      const boardId = String(boardSummary.id);
      const project = projectMap.get(String(boardSummary.projectId));
      const skipArchived = isArchivedBoard(boardSummary) && !includeArchived;
      const boardDoc = skipArchived ? { item: boardSummary } : await client.getBoard(boardId);
      const plan = planBoardMigration(boardDoc, {
        includeHubTickets,
        includeArchived,
        renameLabels,
        knownListIds: knownListIdsByBoard[boardId] || [],
      });

      totalWritesPlanned += plan.writes.length;
      let writesExecuted = 0;
      if (!dryRun) {
        for (const op of plan.writes) {
          try {
            if (op.kind === 'rename_list') {
              await client.renameList(op.listId, op.toName);
              writesExecuted += 1;
              manifestRenames.push({
                kind: 'list',
                id: op.listId,
                boardId,
                fromName: op.fromName,
                toName: op.toName,
              });
            } else if (op.kind === 'rename_label') {
              await client.renameLabel(op.labelId, op.toName);
              writesExecuted += 1;
              manifestRenames.push({
                kind: 'label',
                id: op.labelId,
                boardId,
                fromName: op.fromName,
                toName: op.toName,
              });
            }
            persistChosenManifest();
          } catch (err) {
            persistChosenManifest();
            err.manifest = manifestDoc();
            err.manifestPath = writtenManifestPath;
            throw err;
          }
        }
      }
      totalWritesExecuted += writesExecuted;

      if (plan.skipped) counts.archivedSkipped += 1;
      if (plan.listPlan.status === 'already_canonical') counts.listsAlreadyCanonical += 1;
      if (plan.listPlan.status === 'rename_in_place') counts.listsRenamed += 1;
      if (plan.listPlan.status === 'hold_mixed') counts.listsHeldMixed += 1;
      if (plan.labelPlan.status === 'already_canonical') counts.labelsAlreadyCanonical += 1;
      if (plan.labelPlan.status === 'rename_in_place') counts.labelsRenamed += 1;
      if (plan.labelPlan.status === 'hold_mixed_labels') counts.labelsHeldMixed += 1;

      reportBoards.push({
        projectId: project?.id || null,
        projectName: project?.name || null,
        boardId: plan.boardId || boardId,
        boardName: plan.boardName || String(boardSummary.name || ''),
        skipped: plan.skipped,
        skipReason: plan.skipReason,
        listAction: plan.listPlan.action,
        listStatus: plan.listPlan.status,
        labelAction: plan.labelPlan.action,
        labelStatus: plan.labelPlan.status,
        preservedIds: {
          lists: plan.listPlan.preservedIds,
          labels: plan.labelPlan.preservedIds,
        },
        plannedWrites: plan.writes.length,
        writesCount: writesExecuted,
        operations: plan.writes.map(({ kind, listId, labelId, fromName, toName }) => ({
          kind,
          ...(listId ? { listId } : {}),
          ...(labelId ? { labelId } : {}),
          ...(fromName ? { fromName } : {}),
          ...(toName ? { toName } : {}),
        })),
        warnings: plan.warnings,
      });
    }
  } catch (err) {
    persistChosenManifest();
    err.manifest = manifestDoc();
    err.manifestPath = writtenManifestPath;
    throw err;
  }

  return {
    dryRun,
    includeHubTickets,
    includeArchived,
    renameLabels,
    boardsScanned: boards.length,
    plannedWrites: totalWritesPlanned,
    writesCount: totalWritesExecuted,
    summary: counts,
    boards: reportBoards,
    manifest: manifestDoc(),
    manifestPath: writtenManifestPath,
  };
}

export async function rollbackPlanka({ client, manifest, dryRun = true } = {}) {
  if (!client) throw new Error('client is required');
  const renames = Array.isArray(manifest?.renames) ? manifest.renames : [];
  const operations = [];
  let writesCount = 0;
  for (const entry of [...renames].reverse()) {
    const boardDoc = await client.getBoard(entry.boardId);
    const name = currentName(boardDoc, entry);
    if (name == null) {
      operations.push({ ...entry, action: 'missing', writes: 0 });
      continue;
    }
    if (normalizeListName(name) === normalizeListName(entry.fromName)) {
      operations.push({ ...entry, action: 'already_restored', writes: 0 });
      continue;
    }
    if (normalizeListName(name) !== normalizeListName(entry.toName)) {
      operations.push({ ...entry, action: 'hold_unexpected_name', currentName: name, writes: 0 });
      continue;
    }
    operations.push({
      ...entry,
      action: 'rename_back',
      writes: dryRun ? 0 : 1,
    });
    if (!dryRun) {
      if (entry.kind === 'list') await client.renameList(entry.id, entry.fromName);
      else await client.renameLabel(entry.id, entry.fromName);
      writesCount += 1;
    }
  }
  return {
    dryRun,
    plannedWrites: operations.filter((op) => op.action === 'rename_back').length,
    writesCount,
    operations,
  };
}

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    dryRun: true,
    apply: false,
    includeHubTickets: false,
    includeArchived: false,
    renameLabels: false,
    rollback: '',
    manifest: '',
    projects: [],
    plankaUrl: env.PLANKA_URL || '',
    apiKey: env.PLANKA_API_KEY || '',
    token: env.PLANKA_TOKEN || '',
    help: false,
  };
  let sawDryRun = false;
  let sawApply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      sawDryRun = true;
      opts.dryRun = true;
    } else if (arg === '--apply') {
      sawApply = true;
      opts.apply = true;
      opts.dryRun = false;
    } else if (arg === '--include-hub-tickets') opts.includeHubTickets = true;
    else if (arg === '--include-archived') opts.includeArchived = true;
    else if (arg === '--rename-labels') opts.renameLabels = true;
    else if (arg === '--rollback') opts.rollback = String(argv[++i] || '');
    else if (arg === '--manifest') opts.manifest = String(argv[++i] || '');
    else if (arg === '--projects') {
      opts.projects = String(argv[++i] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--planka-url') opts.plankaUrl = String(argv[++i] || '');
    else if (arg === '--api-key') opts.apiKey = String(argv[++i] || '');
    else if (arg === '--token') opts.token = String(argv[++i] || '');
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (sawDryRun && sawApply) throw new Error('Pass only one of --dry-run and --apply');
  if (opts.rollback && !opts.apply) opts.dryRun = true;
  return opts;
}

const USAGE = `Usage: node tools/migrate/migrate-planka-admin-review.mjs [options]

One-shot Planka migration for Admin Review lists. Label rename is opt-in.
Deploy dual-name runtime first, then dry-run, then --apply.

Options:
  --dry-run                  Plan only, zero writes (default)
  --apply                    Execute in-place PATCH renames and write a manifest
  --rollback <manifest>      Plan a restore from a manifest; add --apply to write
  --manifest <path>          Manifest path (default: ${DEFAULT_MANIFEST} on --apply)
  --rename-labels            Also rename needs-human labels to needs-admin
  --include-hub-tickets      Also rename legacy Hub tickets decision list -> Needs Admin
  --include-archived         Include boards whose name starts with [ARCHIVED
  --projects <a,b>           Comma-separated project name allowlist
  --planka-url <url>         Planka base URL (or PLANKA_URL env)
  --api-key <key>            Planka API key (or PLANKA_API_KEY env)
  --token <jwt>              Planka bearer token (or PLANKA_TOKEN env)
  -h, --help                 Show this help
`;

async function main() {
  const opts = parseArgs();
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  const client = createPlankaHttpClient({
    baseUrl: opts.plankaUrl,
    apiKey: opts.apiKey,
    token: opts.token,
  });
  if (opts.rollback) {
    const manifest = JSON.parse(readFileSync(opts.rollback, 'utf8'));
    const report = await rollbackPlanka({ client, manifest, dryRun: opts.dryRun });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const report = await migratePlanka({
    client,
    dryRun: opts.dryRun,
    includeHubTickets: opts.includeHubTickets,
    includeArchived: opts.includeArchived,
    renameLabels: opts.renameLabels,
    projects: opts.projects,
    manifestPath: opts.dryRun ? '' : opts.manifest || DEFAULT_MANIFEST,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    if (err?.manifestPath) {
      process.stderr.write(`migrate-planka-admin-review: manifest ${err.manifestPath}\n`);
    }
    process.stderr.write(`migrate-planka-admin-review: ${err.message}\n`);
    process.exit(1);
  });
}

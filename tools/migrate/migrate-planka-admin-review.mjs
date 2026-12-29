#!/usr/bin/env node
// Repeatable, idempotent Planka migration tool (Axle #84):
//   - Project board review list: "Human Review" -> "Admin Review" (in-place PATCH /api/lists/:id)
//   - Queue label across boards: "needs-human"  -> "needs-admin"  (in-place PATCH /api/labels/:id)
//   - Optional (--include-hub-tickets): Hub tickets decision list "Needs Human" / "Human Review"
//     -> "Needs Admin" (in-place PATCH /api/lists/:id)
//
// Invariants:
// - --dry-run is the default; zero writes occur unless --apply is explicitly passed.
// - In-place PATCH renames preserve exact Planka list/label IDs, card positions, history,
//   card-label attachments, webhooks, and active mention_queue claims.
// - Mixed boards (both canonical and legacy lists/labels) HOLD by default; never auto-merges
//   or auto-deletes any list, label, or card.
// - Archived boards (/^\[ARCHIVED\b/i) are always skipped.
// - Running a second time with --apply is a strict 0-write no-op.

import { pathToFileURL } from 'node:url';
import {
  NEEDS_ADMIN_LABEL,
  normalizeListName,
  REVIEW_LIST_CANONICAL,
  resolveReviewLists,
  reviewListMigrationPlan,
} from '../../services/control-api/src/review-list-compat.js';

const ARCHIVED_BOARD_RE = /^\[ARCHIVED\b/i;
const ADMIN_LABEL_NORMS = new Set(['needs-admin', 'needs admin']);
const LEGACY_LABEL_NORMS = new Set(['needs-human', 'needs human']);
const HUB_TICKETS_CANONICAL = 'Needs Admin';
const HUB_TICKETS_CANONICAL_NORM = 'needs admin';
const HUB_TICKETS_LEGACY_NORMS = new Set(['needs human', 'human review']);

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

function cardLabelsOf(boardDoc) {
  if (Array.isArray(boardDoc?.included?.cardLabels)) return boardDoc.included.cardLabels;
  if (Array.isArray(boardDoc?.cardLabels)) return boardDoc.cardLabels;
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

function cardIdsByLabel(cardLabels) {
  const map = new Map();
  for (const cl of cardLabels) {
    if (!cl || cl.labelId == null || cl.cardId == null) continue;
    const lid = String(cl.labelId);
    const cid = String(cl.cardId);
    if (!map.has(lid)) map.set(lid, new Set());
    map.get(lid).add(cid);
  }
  return map;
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

function planLabels(labels, cardLabels, { reattachMixedLabels = false } = {}) {
  const adminLabels = labels.filter((l) => l && ADMIN_LABEL_NORMS.has(normalizeListName(l.name)));
  const legacyLabels = labels.filter((l) => l && LEGACY_LABEL_NORMS.has(normalizeListName(l.name)));
  const byLabel = cardIdsByLabel(cardLabels);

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

  // Mixed labels (both canonical and legacy, or duplicate labels of either kind).
  const all = [...adminLabels, ...legacyLabels];
  const summaryDesc = all
    .map((l) => `${l.name} [id=${l.id}, cards=${(byLabel.get(String(l.id)) || new Set()).size}]`)
    .join(', ');

  if (reattachMixedLabels && adminLabels.length === 1 && legacyLabels.length >= 1) {
    const canonicalId = String(adminLabels[0].id);
    const alreadyCanonical = byLabel.get(canonicalId) || new Set();
    const writes = [];
    const queued = new Set();
    for (const legacy of legacyLabels) {
      const legacyCards = byLabel.get(String(legacy.id)) || new Set();
      for (const cardId of legacyCards) {
        if (alreadyCanonical.has(cardId) || queued.has(cardId)) continue;
        queued.add(cardId);
        writes.push({
          kind: 'attach_label',
          method: 'POST',
          path: `/api/cards/${encodeURIComponent(cardId)}/card-labels`,
          cardId,
          labelId: canonicalId,
          body: { labelId: canonicalId },
        });
      }
    }
    return {
      status: writes.length > 0 ? 'reattach_mixed_labels' : 'mixed_labels_reattached',
      action: writes.length > 0 ? 'reattach-mixed-labels' : 'hold-mixed-labels',
      writes,
      warnings: [
        `Mixed labels (${summaryDesc}); legacy label kept untouched (never auto-deleted while cards reference it)`,
      ],
      preservedIds: all.map((l) => String(l.id)),
    };
  }

  return {
    status: 'hold_mixed_labels',
    action: 'hold-mixed-labels',
    writes: [],
    warnings: [
      `Mixed labels (${summaryDesc}); holding without automatic merge or delete (pass --reattach-mixed-labels to attach canonical ${NEEDS_ADMIN_LABEL} alongside legacy label)`,
    ],
    preservedIds: all.map((l) => String(l.id)),
  };
}

/** Pure planner for one Planka board document. Performs zero I/O. */
export function planBoardMigration(
  boardDoc,
  { includeHubTickets = false, reattachMixedLabels = false, knownListIds = [] } = {},
) {
  const board =
    boardDoc?.item && typeof boardDoc.item === 'object' ? boardDoc.item : boardDoc || {};
  const boardId = String(board.id ?? '');
  const boardName = String(board.name ?? '');

  if (isArchivedBoard(board)) {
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
  const cardLabels = cardLabelsOf(boardDoc);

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

  const labelPlan = planLabels(labels, cardLabels, { reattachMixedLabels });
  const writes = [...listPlan.writes, ...labelPlan.writes];
  const warnings = [...listPlan.warnings, ...labelPlan.warnings];

  return {
    boardId,
    boardName,
    skipped: false,
    skipReason: null,
    listPlan,
    labelPlan,
    writes,
    warnings,
  };
}

/** Create a minimal Planka 2.x HTTP API client using native fetch. */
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
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new Error(`Planka ${method} ${path} failed (${res.status}): ${text.slice(0, 200)}`);
    }
    return json;
  }

  return {
    listProjects: () => request('GET', '/api/projects'),
    getBoard: (boardId) => request('GET', `/api/boards/${encodeURIComponent(String(boardId))}`),
    renameList: (listId, name) =>
      request('PATCH', `/api/lists/${encodeURIComponent(String(listId))}`, { name }),
    renameLabel: (labelId, name) =>
      request('PATCH', `/api/labels/${encodeURIComponent(String(labelId))}`, { name }),
    attachCardLabel: (cardId, labelId) =>
      request('POST', `/api/cards/${encodeURIComponent(String(cardId))}/card-labels`, { labelId }),
  };
}

/**
 * Run the migration plan (and apply writes iff dryRun === false) across all non-archived boards
 * in the selected projects. Returns a structured JSON audit report.
 */
export async function migratePlanka({
  client,
  dryRun = true,
  includeHubTickets = false,
  reattachMixedLabels = false,
  projects = [],
  knownListIdsByBoard = {},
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
    mixedLabelsReattached: 0,
  };

  for (const boardSummary of boards) {
    const boardId = String(boardSummary.id);
    const project = projectMap.get(String(boardSummary.projectId));
    const boardDoc = isArchivedBoard(boardSummary)
      ? { item: boardSummary }
      : await client.getBoard(boardId);
    const plan = planBoardMigration(boardDoc, {
      includeHubTickets,
      reattachMixedLabels,
      knownListIds: knownListIdsByBoard[boardId] || [],
    });

    totalWritesPlanned += plan.writes.length;
    let writesExecuted = 0;
    if (!dryRun) {
      for (const op of plan.writes) {
        if (op.kind === 'rename_list') {
          await client.renameList(op.listId, op.toName);
          writesExecuted += 1;
        } else if (op.kind === 'rename_label') {
          await client.renameLabel(op.labelId, op.toName);
          writesExecuted += 1;
        } else if (op.kind === 'attach_label') {
          await client.attachCardLabel(op.cardId, op.labelId);
          writesExecuted += 1;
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
    if (plan.labelPlan.status === 'reattach_mixed_labels') {
      counts.mixedLabelsReattached += plan.labelPlan.writes.length;
    }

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
      operations: plan.writes.map(({ kind, listId, labelId, cardId, fromName, toName }) => ({
        kind,
        ...(listId ? { listId } : {}),
        ...(labelId ? { labelId } : {}),
        ...(cardId ? { cardId } : {}),
        ...(fromName ? { fromName } : {}),
        ...(toName ? { toName } : {}),
      })),
      warnings: plan.warnings,
    });
  }

  return {
    dryRun,
    includeHubTickets,
    reattachMixedLabels,
    boardsScanned: boards.length,
    plannedWrites: totalWritesPlanned,
    writesCount: totalWritesExecuted,
    summary: counts,
    boards: reportBoards,
  };
}

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    dryRun: true,
    includeHubTickets: false,
    reattachMixedLabels: false,
    projects: [],
    plankaUrl: env.PLANKA_URL || '',
    apiKey: env.PLANKA_API_KEY || '',
    token: env.PLANKA_TOKEN || '',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--apply') opts.dryRun = false;
    else if (arg === '--include-hub-tickets') opts.includeHubTickets = true;
    else if (arg === '--reattach-mixed-labels') opts.reattachMixedLabels = true;
    else if (arg === '--projects') {
      opts.projects = String(argv[++i] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--planka-url') {
      opts.plankaUrl = String(argv[++i] || '');
    } else if (arg === '--api-key') {
      opts.apiKey = String(argv[++i] || '');
    } else if (arg === '--token') {
      opts.token = String(argv[++i] || '');
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const USAGE = `Usage: node tools/migrate/migrate-planka-admin-review.mjs [options]

Repeatable, idempotent Planka migration for Admin Review lists and needs-admin labels.

Options:
  --dry-run                  Plan only, zero writes (default)
  --apply                    Execute in-place PATCH renames (preserving IDs, cards, and history)
  --include-hub-tickets      Also rename legacy Hub tickets decision list -> Needs Admin
  --reattach-mixed-labels    On mixed-label boards, attach canonical needs-admin to cards with legacy label
  --projects <a,b>           Comma-separated project name allowlist (default: all visible projects)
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
  const report = await migratePlanka({
    client,
    dryRun: opts.dryRun,
    includeHubTickets: opts.includeHubTickets,
    reattachMixedLabels: opts.reattachMixedLabels,
    projects: opts.projects,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`migrate-planka-admin-review: ${err.message}\n`);
    process.exit(1);
  });
}

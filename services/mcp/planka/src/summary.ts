/**
 * Pure helpers for the read tools (plan C11): the `## STATE` block (card-state.v1) parsed from a
 * card description, the comment shapes of board-conventions (`## REPORT`, `## REVIEW`,
 * `## DISPATCH`, `## DECISION NEEDED`, `## SWEEP`) and the compact board summary the sweep and
 * the personas read. No I/O; nothing here knows a tenant or a credential.
 */

export type CommentShape =
  | 'REPORT'
  | 'REVIEW'
  | 'DISPATCH'
  | 'DECISION NEEDED'
  | 'SWEEP'
  | 'TRIAGE';

const SHAPE_RE = /^##\s+(REPORT|REVIEW|DISPATCH|DECISION NEEDED|SWEEP|TRIAGE)\b[ \t]*([^\n]*)/m;

const RUNNER_LINE_RE = /^runner:\s*`?([A-Za-z0-9_-]+)`?/m;

/** First `## <SHAPE>` heading in a comment: the shape, the word after it, and a runner id when the comment names one. TRIAGE is a human answer to a failed runner and is not a sweep. */
export function commentShape(
  text: string | null | undefined,
): { shape: CommentShape; kind: string | null; runnerId: string | null } | null {
  if (!text) return null;
  const m = SHAPE_RE.exec(text.trimStart());
  if (!m) return null;
  const rest = (m[2] ?? '').trim();
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const kind = rest ? rest.split(/\s+/)[0]!.replace(/[^A-Za-z0-9_.:-]/g, '') || null : null;
  const runner = RUNNER_LINE_RE.exec(text);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const runnerId = runner && runner[1]!.length >= 8 ? runner[1]! : null;
  return { shape: m[1] as CommentShape, kind, runnerId };
}

/** First fenced ```json block of a description (the `## STATE` block). */
export function parseStateBlock(description: string | null | undefined): {
  state: Record<string, unknown> | null;
  error: string | null;
} {
  if (!description) return { state: null, error: 'no STATE block' };
  const m = /```json\s*\n([\s\S]*?)```/.exec(description);
  if (!m) return { state: null, error: 'no STATE block' };
  try {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const v = JSON.parse(m[1]!);
    if (!v || typeof v !== 'object' || Array.isArray(v))
      return { state: null, error: 'STATE block is not a JSON object' };
    return { state: v as Record<string, unknown>, error: null };
  } catch (e) {
    return {
      state: null,
      error: `STATE block is invalid json: ${(e as Error).message.slice(0, 80)}`,
    };
  }
}

export interface CommentView {
  id: string;
  cardId: string | null;
  by: string | null;
  userId: string | null;
  text: string;
  shape: CommentShape | null;
  kind: string | null;
  runnerId: string | null;
  createdAt: string | null;
  updatedAt?: string | null;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function userName(users: any[] | undefined, id: string | null | undefined): string | null {
  if (!id) return null;
  const u = (users ?? []).find((x) => x?.id === id);
  return u?.username ?? u?.name ?? id;
}

/** `GET /cards/:id/comments` document -> oldest first, author resolved, shape detected. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function commentsView(doc: any, cardId: string): CommentView[] {
  const users = doc?.included?.users ?? [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const items: any[] = doc?.items ?? [];
  return items
    .map((c) => {
      const s = commentShape(c?.text);
      return {
        id: String(c?.id),
        cardId: c?.cardId ?? cardId,
        by: userName(users, c?.userId),
        userId: c?.userId ?? null,
        text: String(c?.text ?? ''),
        shape: s?.shape ?? null,
        kind: s?.kind ?? null,
        runnerId: s?.runnerId ?? null,
        createdAt: c?.createdAt ?? null,
        updatedAt: c?.updatedAt ?? null,
      };
    })
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
}

export interface ListView {
  id: string;
  name: string;
  position: number | null;
  type: string;
}

/** Lists of a board document in position order; `type` (active, closed, archive, trash) as Planka 2.x reports it. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function listsView(board: any): ListView[] {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const lists: any[] = board?.included?.lists ?? [];
  return lists
    .map((l) => ({
      id: String(l.id),
      name: String(l.name ?? ''),
      position: typeof l.position === 'number' ? l.position : null,
      type: String(l.type ?? 'active'),
    }))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

export function labelsView(
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  board: any,
): { id: string; name: string; color: string | null; position: number | null }[] {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const labels: any[] = board?.included?.labels ?? [];
  return labels
    .map((l) => ({
      id: String(l.id),
      name: String(l.name ?? ''),
      color: l.color ?? null,
      position: typeof l.position === 'number' ? l.position : null,
    }))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

export interface CardSummary {
  id: string;
  name: string;
  listId: string;
  list: string;
  labels: string[];
  assignees: string[];
  dueDate: string | null;
  isDueCompleted: boolean;
  overdue: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  state: Record<string, unknown> | null;
  stateError: string | null;
  lastComment?: {
    id: string;
    shape: CommentShape | null;
    kind: string | null;
    runnerId: string | null;
    by: string | null;
    at: string | null;
  } | null;
}

export interface BoardSummary {
  board: { id: string; name: string; projectId: string | null };
  lists: { id: string; name: string; cards: number }[];
  epic: CardSummary | null;
  cards: CardSummary[];
  generatedAt: string;
}

/** Compact summary of a `GET /boards/:id` document: active lists as states, cards without descriptions, parsed STATE. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function boardSummary(board: any, now: () => number = () => Date.now()): BoardSummary {
  const inc = board?.included ?? {};
  const lists = listsView(board).filter((l) => l.type === 'active');
  const listById = new Map(lists.map((l) => [l.id, l.name]));
  const labelById = new Map<string, string>(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    (inc.labels ?? []).map((l: any) => [String(l.id), String(l.name ?? '')]),
  );
  const labelsByCard = new Map<string, string[]>();
  for (const cl of inc.cardLabels ?? []) {
    const arr = labelsByCard.get(String(cl.cardId)) ?? [];
    const name = labelById.get(String(cl.labelId));
    if (name !== undefined) arr.push(name);
    labelsByCard.set(String(cl.cardId), arr);
  }
  const membersByCard = new Map<string, string[]>();
  for (const cm of inc.cardMemberships ?? []) {
    const arr = membersByCard.get(String(cm.cardId)) ?? [];
    arr.push(userName(inc.users, cm.userId) ?? String(cm.userId));
    membersByCard.set(String(cm.cardId), arr);
  }
  const nowMs = now();
  const cards: CardSummary[] = (inc.cards ?? [])
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .filter((c: any) => listById.has(String(c.listId)))
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .map((c: any) => {
      const { state, error } = parseStateBlock(c.description);
      const due = c.dueDate ?? null;
      const done = c.isDueCompleted === true;
      return {
        id: String(c.id),
        name: String(c.name ?? ''),
        listId: String(c.listId),
        list: listById.get(String(c.listId)) ?? '',
        labels: (labelsByCard.get(String(c.id)) ?? []).sort(),
        assignees: (membersByCard.get(String(c.id)) ?? []).sort(),
        dueDate: due,
        isDueCompleted: done,
        overdue: !!due && !done && Date.parse(due) < nowMs,
        createdAt: c.createdAt ?? null,
        updatedAt: c.updatedAt ?? null,
        state,
        stateError: error,
      };
    })
    .sort(
      (a: CardSummary, b: CardSummary) =>
        a.list.localeCompare(b.list) || a.name.localeCompare(b.name),
    );
  const counts = new Map<string, number>();
  for (const c of cards) counts.set(c.listId, (counts.get(c.listId) ?? 0) + 1);
  const epic =
    cards.find((c) => c.state?.card === 'EPIC') ??
    cards.find((c) => /^EPIC\b/i.test(c.name)) ??
    null;
  return {
    board: {
      id: String(board?.item?.id ?? ''),
      name: String(board?.item?.name ?? ''),
      projectId: board?.item?.projectId ?? null,
    },
    lists: lists.map((l) => ({ id: l.id, name: l.name, cards: counts.get(l.id) ?? 0 })),
    epic,
    cards,
    generatedAt: new Date(nowMs).toISOString(),
  };
}

export interface CardMatch {
  id: string;
  name: string;
  boardId: string;
  board: string;
  listId: string;
  list: string;
  matchedIn: 'name' | 'description';
}

/** Cards of a board document whose name or description contains `query` (case-insensitive), optionally in one list. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function searchBoard(board: any, query: string, listName?: string): CardMatch[] {
  const q = query.toLowerCase();
  const lists = listsView(board);
  const listById = new Map(lists.map((l) => [l.id, l.name]));
  const out: CardMatch[] = [];
  for (const c of board?.included?.cards ?? []) {
    const list = listById.get(String(c.listId)) ?? '';
    if (listName && list.toLowerCase() !== listName.toLowerCase()) continue;
    const inName = String(c.name ?? '')
      .toLowerCase()
      .includes(q);
    const inDesc =
      !inName &&
      String(c.description ?? '')
        .toLowerCase()
        .includes(q);
    if (!inName && !inDesc) continue;
    out.push({
      id: String(c.id),
      name: String(c.name ?? ''),
      boardId: String(board?.item?.id ?? c.boardId ?? ''),
      board: String(board?.item?.name ?? ''),
      listId: String(c.listId),
      list,
      matchedIn: inName ? 'name' : 'description',
    });
  }
  return out;
}

export interface MentionView {
  id: string;
  type: string;
  cardId: string | null;
  cardName: string | null;
  boardId: string | null;
  commentId: string | null;
  by: string | null;
  isRead: boolean;
  excerpt: string | null;
  createdAt: string | null;
}

/** `GET /notifications` document -> the API user's notifications of the wanted types, newest first. */
export function mentionsView(
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  doc: any,
  opts: { types?: string[]; unreadOnly?: boolean; since?: string } = {},
): MentionView[] {
  const types = new Set(opts.types?.length ? opts.types : ['mentionInComment']);
  const users = doc?.included?.users ?? [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const cards: any[] = doc?.included?.cards ?? [];
  const sinceMs = opts.since ? Date.parse(opts.since) : NaN;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const items: any[] = doc?.items ?? [];
  return items
    .filter((n) => types.has(String(n?.type)))
    .filter((n) => !opts.unreadOnly || n?.isRead !== true)
    .filter((n) => Number.isNaN(sinceMs) || Date.parse(n?.createdAt ?? '') >= sinceMs)
    .map((n) => {
      const card = cards.find((c) => c?.id === n?.cardId);
      const text = typeof n?.data?.text === 'string' ? n.data.text : null;
      return {
        id: String(n.id),
        type: String(n.type),
        cardId: n.cardId ?? null,
        cardName: card?.name ?? n?.data?.card?.name ?? null,
        boardId: card?.boardId ?? null,
        commentId: n.commentId ?? null,
        by: userName(users, n.creatorUserId),
        isRead: n.isRead === true,
        excerpt: text ? text.replace(/\s+/g, ' ').trim().slice(0, 240) : null,
        createdAt: n.createdAt ?? null,
      };
    })
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
}

export interface ProjectsView {
  items: {
    id: string;
    name: string;
    description: string | null;
    isHidden: boolean;
    isFavorite: boolean;
    ownerProjectManagerId: string | null;
    createdAt: string | null;
    updatedAt: string | null;
  }[];
  included: {
    boards: { id: string; projectId: string; name: string; position: number | null }[];
    projectManagers: { projectId: string; userId: string }[];
    users: { id: string; name: string; username: string | null }[];
  };
}

/**
 * Compact view of `GET /projects` (Planka 2.1 `{ items, included }`): projects, their boards, managers
 * and the managers' names. User settings, board memberships, custom fields, notification services and
 * background images are dropped: with them fifteen projects are ~60,000 characters of pretty JSON.
 */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function projectsView(doc: any): ProjectsView {
  const inc = doc?.included ?? {};
  const str = (v: unknown): string | null =>
    v === null || v === undefined || v === '' ? null : String(v);
  const items = (Array.isArray(doc?.items) ? doc.items : [])
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .filter((p: any) => p && p.id != null)
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .map((p: any) => ({
      id: String(p.id),
      name: String(p.name ?? ''),
      description: str(p.description),
      isHidden: p.isHidden === true,
      isFavorite: p.isFavorite === true,
      ownerProjectManagerId: str(p.ownerProjectManagerId),
      createdAt: str(p.createdAt),
      updatedAt: str(p.updatedAt),
    }));
  const boards = (Array.isArray(inc.boards) ? inc.boards : [])
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .filter((b: any) => b && b.id != null)
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .map((b: any) => ({
      id: String(b.id),
      projectId: String(b.projectId ?? ''),
      name: String(b.name ?? ''),
      position: typeof b.position === 'number' ? b.position : null,
    }))
    .sort(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (a: any, b: any) =>
        a.projectId.localeCompare(b.projectId) || (a.position ?? 0) - (b.position ?? 0),
    );
  const projectManagers = (Array.isArray(inc.projectManagers) ? inc.projectManagers : [])
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .filter((m: any) => m && m.projectId != null && m.userId != null)
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .map((m: any) => ({ projectId: String(m.projectId), userId: String(m.userId) }));
  const users = (Array.isArray(inc.users) ? inc.users : [])
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .filter((u: any) => u && u.id != null)
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .map((u: any) => ({ id: String(u.id), name: String(u.name ?? ''), username: str(u.username) }));
  return { items, included: { boards, projectManagers, users } };
}

/**
 * The `limit` most recently updated cards, newest first. Cards without a valid
 * updatedAt sort last, in their original order. Used to bound per-card comment reads.
 */
export function recentCards<T extends { updatedAt?: string | null }>(
  cards: T[],
  limit: number,
): T[] {
  const at = (c: T) => {
    const t = c?.updatedAt ? Date.parse(c.updatedAt) : Number.NaN;
    return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY;
  };
  return cards
    .map((c, i) => ({ c, i, t: at(c) }))
    .sort((a, b) => (b.t === a.t ? a.i - b.i : b.t > a.t ? 1 : -1))
    .slice(0, Math.max(0, limit))
    .map((x) => x.c);
}

/**
 * Thin Planka REST client, bound to a single tenant's creds.
 *
 * Planka exposes a REST API at `<apiUrl>/<resource>` authenticated with the
 * `x-api-key: <apiKey>` header (NOT `Authorization: Bearer`). `apiUrl` already
 * includes the `/api` suffix (e.g. https://<tenant-planka-host>/api).
 *
 * Response shapes (per project-management skill):
 *   - single-object mutations/reads -> { item: {...} }
 *   - collections                   -> { items: [...], included: {...} }
 * `included` carries related resources (boards, lists, cards, users, ...).
 *
 * Every call is bound to ONE tenant's creds (passed in by the resolver) — there
 * is no ambient/default endpoint. The full x-api-key value is sent verbatim;
 * this is server-side node http (no shell), so no redaction/truncation applies
 * here. (Operators testing with curl MUST use a header file — see README.)
 */
import type { TenantCreds } from './tenants.js';

const TIMEOUT_MS = 15000;

/** A path segment the WHATWG URL parser treats as . or .. (also %2e forms). */
function isDotSegment(seg: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(seg);
  } catch {
    decoded = seg;
  }
  return decoded === '.' || decoded === '..';
}

/**
 * The path part of a request target, read before URL parsing: new URL() and fetch both
 * resolve . and .. segments, so the check has to look at the original text.
 */
function rawPathname(target: string): string {
  const m = /^https?:\/\/[^/?#]*([^?#]*)/i.exec(target);
  return m ? (m[1] ?? '') : (target.split(/[?#]/, 1)[0] ?? '');
}

/** fetch resolves . and .. before sending; refuse those segments even after encoding. */
export function assertNoDotSegments(target: string): void {
  if (
    rawPathname(target)
      .split(/[\\/]/)
      .some((seg) => seg !== '' && isDotSegment(seg))
  ) {
    throw new Error('refusing a Planka path with a . or .. segment; no Planka call was made');
  }
}

/**
 * Planka snowflake ids are integers wider than 2^53. JSON.parse rounds them, and a rounded
 * board id would seat coding-agent on the wrong board. Quote those integers before parse.
 * Numbers already inside JSON strings are left alone.
 */
export function quoteSnowflakeIds(body: string): string {
  let out = '';
  let inString = false;
  // biome-ignore lint/suspicious/noShadowRestrictedNames: name is existing; renaming is out of scope
  let escape = false;
  for (let i = 0; i < body.length; i++) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const c = body[i]!;
    if (inString) {
      out += c;
      if (escape) {
        escape = false;
        continue;
      }
      if (c === '\\') {
        escape = true;
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      let j = i;
      if (body[j] === '-') j++;
      const start = j;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      while (j < body.length && body[j]! >= '0' && body[j]! <= '9') j++;
      const token = body.slice(i, j);
      const digits = j - start;
      if (digits >= 16) {
        let k = i - 1;
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        while (k >= 0 && /\s/.test(body[k]!)) k--;
        const prev = k >= 0 ? body[k] : '';
        if (prev === ':' || prev === '[' || prev === ',') {
          out += `"${token}"`;
          i = j - 1;
          continue;
        }
      }
      out += token;
      i = j - 1;
      continue;
    }
    out += c;
  }
  return out;
}

/** Structured error for non-2xx Planka REST responses while preserving the existing message format. */
export class PlankaHttpError extends Error {
  readonly status: number;

  constructor(status: number, slug: string, body: string) {
    super(`Planka HTTP ${status} (${slug}): ${body.slice(0, 300)}`);
    this.name = 'PlankaHttpError';
    this.status = status;
  }
}

async function plankaFetch(
  creds: TenantCreds,
  path: string,
  init: RequestInit & { searchParams?: Record<string, string> } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  assertNoDotSegments(path);
  const url = new URL(`${creds.apiUrl}${path}`);
  for (const [k, v] of Object.entries(init.searchParams ?? {})) {
    if (v != null && v !== '') url.searchParams.set(k, v);
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    let attempt = 0;
    const maxAttempts = 3;
    while (true) {
      attempt++;
      const res = await fetch(url, {
        ...init,
        headers: {
          // Full key value, sent verbatim (server-side http, no redaction).
          'x-api-key': creds.apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(init.headers ?? {}),
        },
        signal: ctrl.signal,
      });
      if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        const ra = parseInt(res.headers.get('retry-after') ?? '0', 10);
        const waitMs = ra > 0 ? ra * 1000 : Math.min(4000, 400 * 2 ** (attempt - 1));
        console.warn(
          `[${creds.slug}] Planka ${res.status}, backoff ${waitMs}ms (attempt ${attempt})`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      const body = await res.text();
      if (!res.ok) {
        throw new PlankaHttpError(res.status, creds.slug, body);
      }
      return body ? JSON.parse(quoteSnowflakeIds(body)) : {};
    }
  } finally {
    clearTimeout(t);
  }
}

/** Unwrap a single-object Planka response `{ item: {...} }`. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function unwrapItem(data: any): any {
  return data?.item ?? data;
}

// ---- Reads -----------------------------------------------------------------

/** List all projects visible to the API user. Returns the raw collection. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function listProjects(creds: TenantCreds): Promise<any> {
  return plankaFetch(creds, `/projects`, { method: 'GET' });
}

/** Get a project's detail. `included` carries its boards (and more). */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getProject(creds: TenantCreds, projectId: string): Promise<any> {
  return plankaFetch(creds, `/projects/${encodeURIComponent(projectId)}`, { method: 'GET' });
}

/** Get a board's detail. `included` carries its lists and cards. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getBoard(creds: TenantCreds, boardId: string): Promise<any> {
  return plankaFetch(creds, `/boards/${encodeURIComponent(boardId)}`, { method: 'GET' });
}

/** Get a single card by id (`{ item }` + related `included`). */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getCard(creds: TenantCreds, cardId: string): Promise<any> {
  return plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}`, { method: 'GET' });
}

/** Comments of a card (GET /cards/:id/comments; Planka 2.x). `included.users` carries the authors. */
export async function listComments(
  creds: TenantCreds,
  cardId: string,
  limit?: number,
  all = false,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  if (!all)
    return plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}/comments`, {
      method: 'GET',
      searchParams: limit && limit > 0 ? { limit: String(limit) } : {},
    });
  return listCardCollection(creds, cardId, 'comments', limit);
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function listCardActions(creds: TenantCreds, cardId: string): Promise<any> {
  return listCardCollection(creds, cardId, 'actions');
}

async function listCardCollection(
  creds: TenantCreds,
  cardId: string,
  collection: string,
  limit?: number,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const items: any[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const users = new Map<string, any>();
  const seen = new Set<string>();
  let beforeId = '';
  // Planka 2.x paginates with beforeId, not limit. An unbounded read must
  // positively reach the end. Repeated pages and a safety limit fail closed.
  for (let page = 0; page < 100; page++) {
    const doc = await plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}/${collection}`, {
      method: 'GET',
      searchParams: beforeId ? { beforeId } : {},
    });
    if (!Array.isArray(doc.items)) throw new Error('Planka comment history is incomplete');
    for (const u of doc.included?.users ?? []) users.set(String(u.id), u);
    if (!doc.items.length)
      return { items, included: { users: [...users.values()] }, complete: true };
    for (const c of doc.items) {
      if (!c.id || seen.has(String(c.id)))
        throw new Error('Planka comment pagination did not advance');
      seen.add(String(c.id));
      items.push(c);
    }
    if (limit && items.length >= limit)
      return {
        items: items.sort((a, b) => String(b.id).localeCompare(String(a.id))).slice(0, limit),
        included: { users: [...users.values()] },
        complete: false,
      };
    beforeId = String(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      doc.items.reduce((a: any, b: any) => (BigInt(a.id) < BigInt(b.id) ? a : b)).id,
    );
  }
  throw new Error('Planka comment history exceeded pagination limit');
}

/** Notifications of the API user (GET /notifications): mentions, moves, comments on the user's cards. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function listNotifications(creds: TenantCreds): Promise<any> {
  return plankaFetch(creds, `/notifications`, { method: 'GET' });
}

// ---- Writes ----------------------------------------------------------------

/**
 * Create a card in a list. Planka routes card creation under the list:
 *   POST /lists/:listId/cards
 * `type` defaults to "project" (task card); position uses the 65536 convention.
 */
export async function createCard(
  creds: TenantCreds,
  listId: string,
  payload: { name: string; description?: string; type?: string; position?: number },
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const body: Record<string, unknown> = {
    name: payload.name,
    type: payload.type ?? 'project',
    position: payload.position ?? 65536,
  };
  if (payload.description != null) body.description = payload.description;
  const data = await plankaFetch(creds, `/lists/${encodeURIComponent(listId)}/cards`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return unwrapItem(data);
}

/**
 * Partial-update a card by id (PATCH /cards/:id). Supports rename/describe/
 * reposition; moving between lists is done by including `listId` (+ position).
 */
export async function updateCard(
  creds: TenantCreds,
  cardId: string,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return unwrapItem(data);
}

/**
 * Move a card to another list. Implemented as a PATCH that sets `listId` and
 * `position` (Planka's documented move pattern).
 */
export async function moveCard(
  creds: TenantCreds,
  cardId: string,
  listId: string,
  position?: number,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return updateCard(creds, cardId, { listId, position: position ?? 65536 });
}

/** Add a comment to a card (POST /cards/:id/comments). */
export async function createComment(
  creds: TenantCreds,
  cardId: string,
  text: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}/comments`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
  return unwrapItem(data);
}

// ---- Writes of the spoke project workflow (plan C12) ------------------------
// Planka 2.x routes the legacy cookbooks verified live: labels need `position`, card labels attach
// under /cards/:id/card-labels and detach with the literal `labelId:` prefix, memberships likewise
// with `userId:`, checklists are task lists under the card, tasks under the task list.

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function listUsers(creds: TenantCreds): Promise<any> {
  return plankaFetch(creds, `/users`, { method: 'GET' });
}
export async function createBoard(
  creds: TenantCreds,
  projectId: string,
  name: string,
  position: number,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/projects/${encodeURIComponent(projectId)}/boards`, {
      method: 'POST',
      body: JSON.stringify({ name, position }),
    }),
  );
}
export async function updateBoard(
  creds: TenantCreds,
  boardId: string,
  patch: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/boards/${encodeURIComponent(boardId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  );
}
export async function createList(
  creds: TenantCreds,
  boardId: string,
  name: string,
  position: number,
  type = 'active',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/boards/${encodeURIComponent(boardId)}/lists`, {
      method: 'POST',
      body: JSON.stringify({ name, type, position }),
    }),
  );
}
/** One finite (active or closed) list with its cards (Planka 2.x GET /lists/:id). Archive and trash lists answer 404. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getList(creds: TenantCreds, listId: string): Promise<any> {
  return plankaFetch(creds, `/lists/${encodeURIComponent(listId)}`, { method: 'GET' });
}
/**
 * PATCH /lists/:id. Planka also accepts `boardId` here (moves the list to another board) and `color`;
 * callers pass only name, position and type, never boardId.
 */
export async function updateList(
  creds: TenantCreds,
  listId: string,
  patch: { name?: string; position?: number; type?: 'active' | 'closed' },
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const body: Record<string, unknown> = {};
  if (patch.name !== undefined) body.name = patch.name;
  if (patch.position !== undefined) body.position = patch.position;
  if (patch.type !== undefined) body.type = patch.type;
  return unwrapItem(
    await plankaFetch(creds, `/lists/${encodeURIComponent(listId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  );
}
export async function createLabel(
  creds: TenantCreds,
  boardId: string,
  name: string,
  color: string,
  position: number,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/boards/${encodeURIComponent(boardId)}/labels`, {
      method: 'POST',
      body: JSON.stringify({ name, color, position }),
    }),
  );
}
export async function addCardLabel(
  creds: TenantCreds,
  cardId: string,
  labelId: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}/card-labels`, {
      method: 'POST',
      body: JSON.stringify({ labelId }),
    }),
  );
}
export async function removeCardLabel(
  creds: TenantCreds,
  cardId: string,
  labelId: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(
      creds,
      `/cards/${encodeURIComponent(cardId)}/card-labels/labelId:${encodeURIComponent(labelId)}`,
      { method: 'DELETE' },
    ),
  );
}
export async function addCardMember(
  creds: TenantCreds,
  cardId: string,
  userId: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}/card-memberships`, {
      method: 'POST',
      body: JSON.stringify({ userId }),
    }),
  );
}
export async function removeCardMember(
  creds: TenantCreds,
  cardId: string,
  userId: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(
      creds,
      `/cards/${encodeURIComponent(cardId)}/card-memberships/userId:${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),
  );
}
export async function addBoardMember(
  creds: TenantCreds,
  boardId: string,
  userId: string,
  role: 'editor' | 'viewer' = 'editor',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/boards/${encodeURIComponent(boardId)}/board-memberships`, {
      method: 'POST',
      body: JSON.stringify({ userId, role }),
    }),
  );
}
/** Planka 2.1.1 PATCH /api/board-memberships/:id. Role is editor or viewer; manager is a project role. */
export async function updateBoardMembership(
  creds: TenantCreds,
  membershipId: string,
  role: 'editor' | 'viewer',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/board-memberships/${encodeURIComponent(membershipId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    }),
  );
}
/** Planka 2.1.1 DELETE /api/board-memberships/:id (the membership id, not userId:). */
export async function deleteBoardMembership(
  creds: TenantCreds,
  membershipId: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/board-memberships/${encodeURIComponent(membershipId)}`, {
      method: 'DELETE',
    }),
  );
}
export async function addProjectManager(
  creds: TenantCreds,
  projectId: string,
  userId: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/projects/${encodeURIComponent(projectId)}/project-managers`, {
      method: 'POST',
      body: JSON.stringify({ userId }),
    }),
  );
}
/** Planka 2.1.1 DELETE /api/project-managers/:id. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteProjectManager(creds: TenantCreds, managerId: string): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/project-managers/${encodeURIComponent(managerId)}`, {
      method: 'DELETE',
    }),
  );
}
export async function createProject(
  creds: TenantCreds,
  payload: { name: string; description?: string; type?: 'shared' | 'private' },
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const body: Record<string, unknown> = { name: payload.name, type: payload.type ?? 'shared' };
  if (payload.description != null) body.description = payload.description;
  return unwrapItem(
    await plankaFetch(creds, `/projects`, { method: 'POST', body: JSON.stringify(body) }),
  );
}
export async function updateProject(
  creds: TenantCreds,
  projectId: string,
  patch: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  );
}
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteProject(creds: TenantCreds, projectId: string): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' }),
  );
}
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteBoard(creds: TenantCreds, boardId: string): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/boards/${encodeURIComponent(boardId)}`, { method: 'DELETE' }),
  );
}
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteList(creds: TenantCreds, listId: string): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/lists/${encodeURIComponent(listId)}`, { method: 'DELETE' }),
  );
}
export async function updateLabel(
  creds: TenantCreds,
  labelId: string,
  patch: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/labels/${encodeURIComponent(labelId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  );
}
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteLabel(creds: TenantCreds, labelId: string): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/labels/${encodeURIComponent(labelId)}`, { method: 'DELETE' }),
  );
}
export async function createTaskList(
  creds: TenantCreds,
  cardId: string,
  name: string,
  position: number,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}/task-lists`, {
      method: 'POST',
      body: JSON.stringify({ name, position }),
    }),
  );
}
export async function createTask(
  creds: TenantCreds,
  taskListId: string,
  name: string,
  position: number,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/task-lists/${encodeURIComponent(taskListId)}/tasks`, {
      method: 'POST',
      body: JSON.stringify({ name, position }),
    }),
  );
}
export async function updateTask(
  creds: TenantCreds,
  taskId: string,
  patch: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  return unwrapItem(
    await plankaFetch(creds, `/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  );
}

/** Liveness check against the tenant's Planka (cheap call). */
export async function pingTenant(creds: TenantCreds): Promise<boolean> {
  try {
    await listProjects(creds);
    return true;
  } catch {
    return false;
  }
}

/** Delete a card (DELETE /cards/:id). Destructive tier; the governed gateway requires an approval. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteCard(creds: TenantCreds, cardId: string): Promise<any> {
  const data = await plankaFetch(creds, `/cards/${encodeURIComponent(cardId)}`, {
    method: 'DELETE',
  });
  return unwrapItem(data);
}

/** Identity of the user authenticated by this exact key. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getMe(creds: TenantCreds): Promise<any> {
  return plankaFetch(creds, `/users/me`, { method: 'GET' });
}

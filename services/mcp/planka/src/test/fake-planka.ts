/**
 * Fake Planka 2.1 for tests: serves the recorded fixture, applies writes to an in-memory copy and
 * records every request's method, path, x-api-key and JSON body. One instance is bound to ONE api
 * key (a tenant's Planka); a request with another key, or with `Authorization: Bearer` instead of
 * `x-api-key`, is refused with 401 exactly like Planka. Write endpoints follow the Planka 2.x
 * routes the legacy cookbooks verified live (labels need `position`, comments live under
 * /cards/:id/comments, card labels detach with the literal `labelId:` prefix, ...).
 */

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = JSON.parse(
  readFileSync(join(here, '..', '..', 'src', 'test', 'fixtures', 'planka-2.1.json'), 'utf8'),
);
export const VALID_COLORS = new Set([
  'berry-red',
  'pumpkin-orange',
  'lagoon-blue',
  'pink-tulip',
  'light-mud',
  'orange-peel',
  'bright-moss',
  'antique-blue',
  'dark-granite',
  'sunny-grass',
  'morning-sky',
  'light-orange',
  'midnight-blue',
  'tank-green',
  'gun-metal',
  'wet-moss',
  'desert-sand',
  'pirate-gold',
]);

export interface Seen {
  method: string;
  path: string;
  apiKey: string | undefined;
  authorization: string | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  body: any;
}

export class FakePlanka {
  readonly seen: Seen[] = [];
  private server: http.Server | null = null;
  private seq = 1000;
  apiUrl = '';
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  fixture: any;

  readonly apiKeys: Set<string>;

  constructor(
    readonly apiKey: string | string[],
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    fixture: any = FIXTURE,
  ) {
    this.fixture = structuredClone(fixture);
    this.apiKeys = new Set(Array.isArray(apiKey) ? apiKey : [apiKey]);
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const port = (this.server!.address() as { port: number }).port;
    this.apiUrl = `http://127.0.0.1:${port}/api`;
    return this;
  }

  /** Exercise the same fake routes without opening a listener. */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const req = new EventEmitter() as any;
    req.url = url.pathname + url.search;
    req.method = init?.method ?? 'GET';
    req.headers = Object.fromEntries(new Headers(init?.headers).entries());
    return new Promise<Response>((resolve) => {
      let status = 200;
      const res = {
        writeHead(code: number) {
          status = code;
        },
        end(body: string) {
          resolve(new Response(body, { status, headers: { 'content-type': 'application/json' } }));
        },
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } as any;
      this.handle(req, res);
      if (init?.body) req.emit('data', String(init.body));
      req.emit('end');
    });
  };

  stop(): void {
    this.server?.close();
  }

  /** Requests since index `from` (helper for per-test slices). */
  since(from: number): Seen[] {
    return this.seen.slice(from);
  }

  private nextId(prefix: string): string {
    return `${prefix}${++this.seq}`;
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private board(id: string): any {
    return this.fixture.boards[id];
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private findList(id: string): { board: any; list: any } | null {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    for (const board of Object.values<any>(this.fixture.boards)) {
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const list = board.included.lists.find((l: any) => l.id === id);
      if (list) return { board, list };
    }
    return null;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      let body: any = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const url = new URL(req.url ?? '/', 'http://x');
      const path = url.pathname.replace(/^\/api/, '');
      const apiKey =
        typeof req.headers['x-api-key'] === 'string'
          ? (req.headers['x-api-key'] as string)
          : undefined;
      this.seen.push({
        method: req.method ?? '?',
        path,
        apiKey,
        authorization: req.headers.authorization,
        body,
      });
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (!apiKey || !this.apiKeys.has(apiKey))
        return json(401, {
          code: 'E_UNAUTHORIZED',
          message: 'Access token is missing, invalid or expired',
        });
      const f = this.fixture;
      const method = req.method ?? 'GET';
      let m: RegExpExecArray | null;

      // ---- reads
      if (method === 'GET') {
        if (path === '/projects') return json(200, f.projects);
        if (path === '/users/me')
          return f.me ? json(200, f.me) : json(404, { code: 'E_NOT_FOUND' });
        if (path === '/users') return json(200, f.users);
        if (path === '/notifications') return json(200, f.notifications);
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        if ((m = /^\/projects\/([^/]+)$/.exec(path)))
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          return f.project[m[1]!]
            ? // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
              json(200, f.project[m[1]!])
            : json(404, { code: 'E_NOT_FOUND' });
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        if ((m = /^\/boards\/([^/]+)$/.exec(path)))
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          return f.boards[m[1]!] ? json(200, f.boards[m[1]!]) : json(404, { code: 'E_NOT_FOUND' });
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        if ((m = /^\/cards\/([^/]+)\/comments$/.exec(path))) {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const c = f.comments[m[1]!];
          if (!c) return json(404, { code: 'E_NOT_FOUND' });
          const limit = Number(url.searchParams.get('limit') ?? 0);
          return json(200, limit > 0 ? { ...c, items: c.items.slice(0, limit) } : c);
        }
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        if ((m = /^\/cards\/([^/]+)$/.exec(path)))
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          return f.cards[m[1]!] ? json(200, f.cards[m[1]!]) : json(404, { code: 'E_NOT_FOUND' });
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        if ((m = /^\/lists\/([^/]+)$/.exec(path))) {
          // Planka 2.x lists/show: finite (active, closed) lists only, with their cards.
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const hit = this.findList(m[1]!);
          if (!hit || !['active', 'closed'].includes(hit.list.type ?? 'active'))
            return json(404, { code: 'E_NOT_FOUND', message: 'List not found' });
          return json(200, {
            item: hit.list,
            included: {
              // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
              cards: hit.board.included.cards.filter((c: any) => c.listId === hit.list.id),
            },
          });
        }
        return json(404, { code: 'E_NOT_FOUND', message: path });
      }

      // ---- writes (Planka 2.x routes)
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/projects\/([^/]+)\/boards$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (!f.project[m[1]!]) return json(404, { code: 'E_NOT_FOUND' });
        if (typeof body?.name !== 'string' || typeof body?.position !== 'number')
          return json(400, { code: 'E_INVALID', message: 'name and position required' });
        const id = this.nextId('nb');
        const item = { id, projectId: m[1], name: body.name, position: body.position };
        // Planka makes the creating API user a member of the new board; a fixture with `creatorUserId` mirrors that.
        const seeded = f.creatorUserId
          ? [{ id: this.nextId('nbm'), boardId: id, userId: f.creatorUserId, role: 'editor' }]
          : [];
        f.boards[id] = {
          item,
          included: {
            lists: [],
            labels: [],
            cards: [],
            cardLabels: [],
            cardMemberships: [],
            users: f.users.items,
            boardMemberships: seeded,
          },
        };
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        f.project[m[1]!].included.boards.push(item);
        return json(200, { item, included: { lists: [], labels: [] } });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'PATCH' && (m = /^\/boards\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const b = this.board(m[1]!);
        if (!b) return json(404, { code: 'E_NOT_FOUND' });
        Object.assign(b.item, body ?? {});
        return json(200, { item: b.item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/boards\/([^/]+)\/lists$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const b = this.board(m[1]!);
        if (!b) return json(404, { code: 'E_NOT_FOUND' });
        if (typeof body?.name !== 'string' || typeof body?.position !== 'number')
          return json(400, { code: 'E_INVALID', message: 'name and position required' });
        const item = {
          id: this.nextId('nl'),
          boardId: m[1],
          name: body.name,
          position: body.position,
          type: body.type ?? 'active',
        };
        b.included.lists.push(item);
        return json(200, { item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'PATCH' && (m = /^\/lists\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const hit = this.findList(m[1]!);
        if (!hit || !['active', 'closed'].includes(hit.list.type ?? 'active'))
          return json(404, { code: 'E_NOT_FOUND', message: 'List not found' });
        if (body?.type != null && !['active', 'closed'].includes(body.type))
          return json(400, { code: 'E_INVALID', message: 'type' });
        if (typeof body?.name === 'string' && body.name.length > 128)
          return json(400, { code: 'E_INVALID', message: 'name too long' });
        Object.assign(hit.list, body ?? {});
        return json(200, { item: hit.list });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/boards\/([^/]+)\/labels$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const b = this.board(m[1]!);
        if (!b) return json(404, { code: 'E_NOT_FOUND' });
        if (typeof body?.position !== 'number')
          return json(400, { code: 'E_INVALID', message: 'position required' });
        if (!VALID_COLORS.has(body?.color))
          return json(400, { code: 'E_INVALID', message: `invalid color ${body?.color}` });
        const item = {
          id: this.nextId('nlb'),
          boardId: m[1],
          name: body.name,
          color: body.color,
          position: body.position,
        };
        b.included.labels.push(item);
        return json(200, { item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/boards\/([^/]+)\/board-memberships$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const b = this.board(m[1]!);
        if (!b) return json(404, { code: 'E_NOT_FOUND' });
        // Planka 2.1.1: a second membership for the same user is 409 E_CONFLICT "User already board member".
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        if ((b.included.boardMemberships ?? []).some((x: any) => x.userId === body?.userId))
          return json(409, { code: 'E_CONFLICT', message: 'User already board member' });
        const item = {
          id: this.nextId('nbm'),
          boardId: m[1],
          userId: body?.userId,
          role: body?.role ?? 'editor',
        };
        b.included.boardMemberships = [...(b.included.boardMemberships ?? []), item];
        return json(200, { item });
      }
      if (method === 'POST' && path === '/projects') {
        if (typeof body?.name !== 'string' || !body.name)
          return json(400, { code: 'E_INVALID', message: 'name required' });
        const id = this.nextId('np');
        const item = {
          id,
          name: body.name,
          type: body.type ?? 'shared',
          description: body.description ?? null,
        };
        f.projects.items.push(item);
        f.project[id] = {
          item,
          included: { boards: [], users: f.users?.items ?? [], projectManagers: [] },
        };
        return json(200, { item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'PATCH' && (m = /^\/projects\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const p = f.project[m[1]!];
        if (!p) return json(404, { code: 'E_NOT_FOUND' });
        Object.assign(p.item, body ?? {});
        return json(200, { item: p.item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/projects\/([^/]+)\/project-managers$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const p = f.project[m[1]!];
        if (!p) return json(404, { code: 'E_NOT_FOUND' });
        p.included.projectManagers = p.included.projectManagers ?? [];
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        if (p.included.projectManagers.some((x: any) => x.userId === body?.userId))
          return json(409, { code: 'E_CONFLICT', message: 'User already project manager' });
        const item = { id: this.nextId('npm'), projectId: m[1], userId: body?.userId };
        p.included.projectManagers.push(item);
        return json(200, { item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'DELETE' && (m = /^\/project-managers\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        for (const p of Object.values<any>(f.project)) {
          const list = p.included?.projectManagers ?? [];
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const hit = list.find((x: any) => x.id === m![1]);
          if (!hit) continue;
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          p.included.projectManagers = list.filter((x: any) => x.id !== m![1]);
          return json(200, { item: hit });
        }
        return json(404, { code: 'E_NOT_FOUND' });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'PATCH' && (m = /^\/board-memberships\/([^/]+)$/.exec(path))) {
        if (body?.role !== 'editor' && body?.role !== 'viewer')
          return json(400, { code: 'E_INVALID', message: 'role must be editor or viewer' });
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        for (const b of Object.values<any>(f.boards)) {
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const hit = (b.included.boardMemberships ?? []).find((x: any) => x.id === m![1]);
          if (!hit) continue;
          hit.role = body.role;
          return json(200, { item: hit });
        }
        return json(404, { code: 'E_NOT_FOUND' });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'DELETE' && (m = /^\/board-memberships\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        for (const b of Object.values<any>(f.boards)) {
          const list = b.included.boardMemberships ?? [];
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const hit = list.find((x: any) => x.id === m![1]);
          if (!hit) continue;
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          b.included.boardMemberships = list.filter((x: any) => x.id !== m![1]);
          return json(200, { item: hit });
        }
        return json(404, { code: 'E_NOT_FOUND' });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'PATCH' && (m = /^\/lists\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const found = Object.values<any>(f.boards)
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          .map((b) => ({ b, list: (b.included.lists ?? []).find((l: any) => l.id === m![1]) }))
          .find((x) => x.list);
        if (!found) return json(404, { code: 'E_NOT_FOUND' });
        Object.assign(found.list, body ?? {});
        return json(200, { item: found.list });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'DELETE' && (m = /^\/lists\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        for (const b of Object.values<any>(f.boards)) {
          const list = b.included.lists ?? [];
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          if (!list.some((l: any) => l.id === m![1])) continue;
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          b.included.lists = list.filter((l: any) => l.id !== m![1]);
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          b.included.cards = (b.included.cards ?? []).filter((c: any) => c.listId !== m![1]);
          return json(200, { item: { id: m[1] } });
        }
        return json(404, { code: 'E_NOT_FOUND' });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'PATCH' && (m = /^\/labels\/([^/]+)$/.exec(path))) {
        if (body?.color != null && !VALID_COLORS.has(body.color))
          return json(400, { code: 'E_INVALID', message: `invalid color ${body.color}` });
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const found = Object.values<any>(f.boards)
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          .map((b) => ({ b, label: (b.included.labels ?? []).find((l: any) => l.id === m![1]) }))
          .find((x) => x.label);
        if (!found) return json(404, { code: 'E_NOT_FOUND' });
        Object.assign(found.label, body ?? {});
        return json(200, { item: found.label });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'DELETE' && (m = /^\/labels\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        for (const b of Object.values<any>(f.boards)) {
          const list = b.included.labels ?? [];
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          if (!list.some((l: any) => l.id === m![1])) continue;
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          b.included.labels = list.filter((l: any) => l.id !== m![1]);
          return json(200, { item: { id: m[1] } });
        }
        return json(404, { code: 'E_NOT_FOUND' });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/lists\/([^/]+)\/cards$/.exec(path))) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const b = Object.values<any>(f.boards).find((x) =>
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          x.included.lists.some((l: any) => l.id === m![1]),
        );
        if (!b) return json(400, { code: 'E_INVALID', message: 'bad listId' });
        const item = {
          id: this.nextId('nc'),
          boardId: b.item.id,
          listId: m[1],
          name: body?.name,
          description: body?.description ?? null,
          position: body?.position ?? 65536,
          dueDate: null,
          isDueCompleted: false,
          createdAt: '2026-09-22T00:00:00.000Z',
          updatedAt: null,
        };
        b.included.cards.push(item);
        f.cards[item.id] = { item, included: { cardLabels: [], taskLists: [], tasks: [] } };
        f.comments[item.id] = { items: [], included: { users: [] } };
        return json(200, { item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'PATCH' && (m = /^\/cards\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const c = f.cards[m[1]!];
        if (!c) return json(404, { code: 'E_NOT_FOUND' });
        if (body?.listId != null) {
          const b = this.board(c.item.boardId);
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          if (!b?.included.lists.some((l: any) => l.id === body.listId))
            return json(400, { code: 'E_INVALID', message: 'bad listId' });
        }
        Object.assign(c.item, body ?? {});
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const bc = this.board(c.item.boardId)?.included.cards.find((x: any) => x.id === c.item.id);
        if (bc) Object.assign(bc, body ?? {});
        return json(200, { item: c.item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/cards\/([^/]+)\/comments$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (!f.comments[m[1]!]) return json(404, { code: 'E_NOT_FOUND' });
        const item = {
          id: this.nextId('ncm'),
          cardId: m[1],
          userId: 'u-api',
          text: body?.text,
          createdAt: '2026-09-22T00:00:00.000Z',
        };
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        f.comments[m[1]!].items.unshift(item);
        return json(200, { item });
      }
      if (method === 'POST' && /^\/cards\/[^/]+\/comment-actions$/.test(path))
        return json(404, { code: 'E_NOT_FOUND' });
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/cards\/([^/]+)\/card-labels$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const c = f.cards[m[1]!];
        if (!c) return json(404, { code: 'E_NOT_FOUND' });
        const item = { id: this.nextId('ncl'), cardId: m[1], labelId: body?.labelId };
        c.included.cardLabels.push(item);
        this.board(c.item.boardId)?.included.cardLabels.push(item);
        return json(200, { item });
      }
      if (
        method === 'DELETE' &&
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        (m = /^\/cards\/([^/]+)\/card-labels\/labelId:([^/]+)$/.exec(path))
      ) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const c = f.cards[m[1]!];
        if (!c) return json(404, { code: 'E_NOT_FOUND' });
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        c.included.cardLabels = c.included.cardLabels.filter((x: any) => x.labelId !== m![2]);
        const b = this.board(c.item.boardId);
        if (b)
          b.included.cardLabels = b.included.cardLabels.filter(
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            (x: any) => !(x.cardId === m![1] && x.labelId === m![2]),
          );
        return json(200, { item: { cardId: m[1], labelId: m[2] } });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/cards\/([^/]+)\/card-memberships$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const c = f.cards[m[1]!];
        if (!c) return json(404, { code: 'E_NOT_FOUND' });
        const item = { id: this.nextId('ncm'), cardId: m[1], userId: body?.userId };
        this.board(c.item.boardId)?.included.cardMemberships.push(item);
        return json(200, { item });
      }
      if (
        method === 'DELETE' &&
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        (m = /^\/cards\/([^/]+)\/card-memberships\/userId:([^/]+)$/.exec(path))
      ) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const c = f.cards[m[1]!];
        if (!c) return json(404, { code: 'E_NOT_FOUND' });
        const b = this.board(c.item.boardId);
        if (b)
          b.included.cardMemberships = b.included.cardMemberships.filter(
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            (x: any) => !(x.cardId === m![1] && x.userId === m![2]),
          );
        return json(200, { item: { cardId: m[1], userId: m[2] } });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/cards\/([^/]+)\/task-lists$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const c = f.cards[m[1]!];
        if (!c) return json(404, { code: 'E_NOT_FOUND' });
        if (typeof body?.position !== 'number')
          return json(400, { code: 'E_INVALID', message: 'position required' });
        const item = {
          id: this.nextId('ntl'),
          cardId: m[1],
          name: body?.name,
          position: body.position,
        };
        c.included.taskLists.push(item);
        return json(200, { item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = /^\/task-lists\/([^/]+)\/tasks$/.exec(path))) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const c = Object.values<any>(f.cards).find((x) =>
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          x.included.taskLists?.some((t: any) => t.id === m![1]),
        );
        if (!c) return json(404, { code: 'E_NOT_FOUND' });
        if (typeof body?.position !== 'number')
          return json(400, { code: 'E_INVALID', message: 'position required' });
        const item = {
          id: this.nextId('nt'),
          taskListId: m[1],
          name: body?.name,
          position: body.position,
          isCompleted: false,
        };
        c.included.tasks.push(item);
        return json(200, { item });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'PATCH' && (m = /^\/tasks\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const c = Object.values<any>(f.cards).find((x) =>
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          x.included.tasks?.some((t: any) => t.id === m![1]),
        );
        if (!c) return json(404, { code: 'E_NOT_FOUND' });
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const t = c.included.tasks.find((x: any) => x.id === m![1]);
        Object.assign(t, body ?? {});
        return json(200, { item: t });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'DELETE' && (m = /^\/cards\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (!f.cards[m[1]!]) return json(404, { code: 'E_NOT_FOUND' });
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        delete f.cards[m[1]!];
        return json(200, { item: { id: m[1] } });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'DELETE' && (m = /^\/boards\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const b = f.boards[m[1]!];
        if (!b) return json(404, { code: 'E_NOT_FOUND' });
        const project = f.project[b.item.projectId];
        if (project?.included?.boards)
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          project.included.boards = project.included.boards.filter((x: any) => x.id !== m![1]);
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        delete f.boards[m[1]!];
        return json(200, { item: { id: m[1] } });
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'DELETE' && (m = /^\/projects\/([^/]+)$/.exec(path))) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const p = f.project[m[1]!];
        if (!p) return json(404, { code: 'E_NOT_FOUND' });
        if ((p.included?.boards ?? []).length)
          return json(422, { code: 'E_UNPROCESSABLE', message: 'Must not have boards' });
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        delete f.project[m[1]!];
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        f.projects.items = f.projects.items.filter((x: any) => x.id !== m![1]);
        return json(200, { item: { id: m[1] } });
      }
      if (/\/api-key$/.test(path))
        return json(403, { code: 'E_FORBIDDEN', message: "never rotate a live user's key" });
      return json(404, { code: 'E_NOT_FOUND', message: `${method} ${path}` });
    });
  }
}

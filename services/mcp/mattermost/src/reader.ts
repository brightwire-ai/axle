import { createHmac, timingSafeEqual } from 'node:crypto';
import type { TenantCreds } from './tenants.js';
export class ReadError extends Error {}
const ID = /^[a-z0-9]{26}$/;
const TTL = 2 * 60 * 60 * 1000;
type Post = {
  id: string;
  channel_id: string;
  root_id?: string;
  message?: string;
  user_id?: string;
  create_at?: number;
  update_at?: number;
  delete_at?: number;
};
type Page = {
  order: string[];
  posts: Record<string, Post>;
  has_next?: boolean;
  next_post_id?: string;
};
export class MattermostReader {
  private fetchImpl: typeof fetch;
  private maxBytes: number;
  private now: () => number;
  constructor(
    private creds: TenantCreds,
    opts: {
      fetchImpl?: typeof fetch;
      maxBytes?: number;
      now?: () => number;
    } = {},
  ) {
    this.fetchImpl = opts.fetchImpl || fetch;
    this.maxBytes = opts.maxBytes || 4 * 1024 * 1024;
    this.now = opts.now || Date.now;
  }
  private allowed(channel: string) {
    if (!ID.test(channel) || !this.creds.channels.includes(channel))
      throw new ReadError('channel is outside the approved allowlist');
  }
  private sign(body: string) {
    return (
      createHmac('sha256', this.creds.token)
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        .update('axle/rag/mm-thread/v1\0' + body)
        .digest('hex')
    );
  }
  private ticket(channel: string, root: string) {
    const body = Buffer.from(
      JSON.stringify([this.creds.slug, channel, root, this.now() + TTL]),
    ).toString('base64url');
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    return body + '.' + this.sign(body);
  }
  private rootFromTicket(channel: string, ticket: string) {
    if (typeof ticket !== 'string' || ticket.length > 1024)
      throw new ReadError('invalid thread ticket');
    const [body, sig, ...extra] = ticket.split('.');
    if (
      !body ||
      !sig ||
      extra.length ||
      !/^[a-f0-9]{64}$/.test(sig) ||
      !timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(this.sign(body), 'hex'))
    )
      throw new ReadError('invalid thread ticket');
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    let v: any;
    try {
      v = JSON.parse(Buffer.from(body, 'base64url').toString());
    } catch {
      throw new ReadError('invalid thread ticket');
    }
    if (
      !Array.isArray(v) ||
      v.length !== 4 ||
      v[0] !== this.creds.slug ||
      v[1] !== channel ||
      typeof v[2] !== 'string' ||
      !ID.test(v[2]) ||
      !Number.isSafeInteger(v[3]) ||
      v[3] < this.now() ||
      v[3] > this.now() + TTL
    )
      throw new ReadError('expired or mismatched thread ticket');
    return v[2] as string;
  }
  private async read<T>(path: string): Promise<T> {
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), 30000);
    try {
      // The signed slug fixes the destination. No caller URL, redirect or public egress.
      const response = await this.fetchImpl(
        `http://mattermost.spoke-${this.creds.slug}.svc:8065/api/v4${path}`,
        {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
            Authorization: 'Bearer ' + this.creds.token,
            Accept: 'application/json',
          },
        },
      );
      if (!response.ok) throw new ReadError(`Mattermost read failed (HTTP ${response.status})`);
      if (Number(response.headers.get('content-length') || 0) > this.maxBytes)
        throw new ReadError('Mattermost response exceeds byte cap');
      if (!response.body) throw new ReadError('Mattermost returned no body');
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const r = await reader.read();
        if (r.done) break;
        bytes += r.value.byteLength;
        if (bytes > this.maxBytes) {
          await reader.cancel();
          throw new ReadError('Mattermost response exceeds byte cap');
        }
        chunks.push(r.value);
      }
      return JSON.parse(Buffer.concat(chunks).toString()) as T;
    } finally {
      clearTimeout(timer);
    }
  }
  private async publicChannel(id: string) {
    this.allowed(id);
    const c = await this.read<{
      id: string;
      type: string;
      team_id: string;
      name: string;
      delete_at: number;
    }>(`/channels/${id}`);
    if (c.id !== id || c.type !== 'O' || c.delete_at || !ID.test(c.team_id))
      throw new ReadError('only active public channels may be read');
    return c;
  }
  async listThreads(channel: string, page = 0) {
    if (!Number.isSafeInteger(page) || page < 0 || page > 1000) throw new ReadError('invalid page');
    const c = await this.publicChannel(channel);
    const team = await this.read<{ id: string; name: string }>(`/teams/${c.team_id}`);
    if (team.id !== c.team_id || !/^[-a-z0-9_]+$/.test(team.name || ''))
      throw new ReadError('invalid channel team');
    const data = await this.read<Page>(
      `/channels/${channel}/posts?page=${page}&per_page=100&skipFetchThreads=true`,
    );
    if (!Array.isArray(data.order) || data.order.length > 100 || !data.posts)
      throw new ReadError('invalid post page');
    const threads = [];
    for (const id of data.order) {
      const p = data.posts[id];
      if (!p || p.id !== id || !ID.test(id) || p.channel_id !== channel)
        throw new ReadError('post page contains an unexpected channel');
      if (p.root_id || p.delete_at) continue;
      threads.push({
        id,
        title: (p.message || '').slice(0, 120) || `Thread ${id}`,
        channel_name: c.name,
        url: `${this.creds.publicUrl}/${encodeURIComponent(team.name)}/pl/${id}`,
        ticket: this.ticket(channel, id),
      });
    }
    return { threads, next_page: data.order.length === 100 ? page + 1 : null };
  }
  async getThread(channel: string, ticket: string) {
    this.allowed(channel);
    const root = this.rootFromTicket(channel, ticket); // No arbitrary post-id probe outside a listed public channel.
    await this.publicChannel(channel);
    const current = await this.read<Post>(`/posts/${root}`);
    if (
      current.id !== root ||
      current.channel_id !== channel ||
      current.root_id ||
      current.delete_at
    )
      throw new ReadError('root no longer belongs to the approved public channel');
    // perPage=0 is the provider's complete-thread mode. Large responses fail the byte/post cap.
    const data = await this.read<Page>(`/posts/${root}/thread?perPage=0`);
    if (data.has_next || data.next_post_id || !data.posts || !data.posts[root])
      throw new ReadError('incomplete Mattermost thread');
    const posts = Object.values(data.posts);
    if (posts.length > 2001) throw new ReadError('Mattermost thread exceeds post cap');
    for (const p of posts)
      if (
        !ID.test(p.id) ||
        p.channel_id !== channel ||
        (p.id === root ? Boolean(p.root_id) : p.root_id !== root)
      )
        throw new ReadError('thread contains an unexpected channel or root');
    posts.sort((a, b) => (a.create_at || 0) - (b.create_at || 0) || a.id.localeCompare(b.id));
    return {
      root_id: root,
      posts: posts
        .filter((p) => !p.delete_at)
        .map((p) => ({
          id: p.id,
          root_id: p.root_id || '',
          user_id: p.user_id || '',
          message: p.message || '',
          create_at: p.create_at || 0,
          update_at: p.update_at || 0,
        })),
    };
  }
}

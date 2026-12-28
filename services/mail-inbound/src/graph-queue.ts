import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export interface GraphInboxEvent {
  slug: string;
  tenantId: string;
  mailboxId: string;
  messageId: string;
}

/** Reason codes must never contain an address, message body, token or exception text. */
export class GraphInboxRejected extends Error {
  constructor(
    readonly reason: 'policy-rejected' | 'oversize' | 'invalid-message' | 'message-gone',
  ) {
    super(reason);
  }
}

export interface InboxScope {
  slug: string;
  tenantId: string;
  mailboxId: string;
}
function scopeKey(s: InboxScope): string {
  return JSON.stringify([s.slug, s.tenantId.toLowerCase(), s.mailboxId.toLowerCase()]);
}

export function inboxEventId(event: GraphInboxEvent): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        event.slug,
        event.tenantId.toLowerCase(),
        event.mailboxId.toLowerCase(),
        event.messageId,
      ]),
    )
    .digest('hex');
}

/** One persistent volume per receiver deployment. Completed rows are replay receipts. */
export class GraphInboxQueue {
  private readonly db: DatabaseSync;

  constructor(
    path: string,
    private readonly now: () => number = Date.now,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS graph_inbox (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        event TEXT,
        available_at INTEGER NOT NULL,
        claim TEXT
      );
      CREATE INDEX IF NOT EXISTS graph_inbox_pending
        ON graph_inbox(available_at) WHERE event IS NOT NULL;
      CREATE TABLE IF NOT EXISTS graph_rejections (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS graph_sync (
        scope TEXT PRIMARY KEY, started INTEGER NOT NULL,
        subscription TEXT, expiry INTEGER NOT NULL DEFAULT 0, cursor TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  state(scope: InboxScope) {
    const key = scopeKey(scope);
    this.db
      .prepare('INSERT INTO graph_sync(scope,started) VALUES(?,?) ON CONFLICT(scope) DO NOTHING')
      .run(key, this.now());
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const row = this.db.prepare('SELECT * FROM graph_sync WHERE scope=?').get(key)!;
    return {
      started: Number(row.started),
      subscriptionId: row.subscription as string | null,
      expiresAt: Number(row.expiry),
      cursor: row.cursor as string | null,
    };
  }

  setSubscription(
    scope: InboxScope,
    previous: string | null,
    next: string | null,
    expires: number,
  ): void {
    const updated = this.db
      .prepare('UPDATE graph_sync SET subscription=?,expiry=? WHERE scope=? AND subscription IS ?')
      .run(next, expires, scopeKey(scope), previous);
    if (!updated.changes) throw new Error('subscription changed concurrently');
  }

  checkpoint(
    scope: InboxScope,
    previous: string | null,
    next: string | null,
    events: GraphInboxEvent[],
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const advanced = this.db
        .prepare('UPDATE graph_sync SET cursor=? WHERE scope=? AND cursor IS ?')
        .run(next, scopeKey(scope), previous);
      if (!advanced.changes) throw new Error('delta cursor changed concurrently');
      this.insert(events);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private insert(events: GraphInboxEvent[]): void {
    const insert = this.db.prepare(
      'INSERT INTO graph_inbox(id,scope,event,available_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING',
    );
    for (const event of events)
      insert.run(inboxEventId(event), scopeKey(event), JSON.stringify(event), this.now());
  }

  enqueueBatch(events: GraphInboxEvent[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.insert(events);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Return only after downstream durably accepts this id. A crash or expired lease can repeat a handoff. */
  async processNext(
    handler: (event: GraphInboxEvent, id: string) => Promise<void>,
    leaseMs = 120_000,
    scope?: InboxScope,
  ): Promise<boolean> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new Error('invalid queue lease');
    const claim = randomUUID();
    const now = this.now();
    const key = scope ? scopeKey(scope) : null;
    const row = this.db
      .prepare(`
      UPDATE graph_inbox SET claim=?, available_at=?
      WHERE id = (SELECT id FROM graph_inbox WHERE event IS NOT NULL AND available_at <= ? AND (? IS NULL OR scope = ?)
                  ORDER BY available_at, id LIMIT 1)
      RETURNING id,event
    `)
      .get(claim, now + leaseMs, now, key, key);
    if (!row) return false;
    const id = String(row.id);
    try {
      await handler(JSON.parse(String(row.event)) as GraphInboxEvent, id);
      this.db
        .prepare('UPDATE graph_inbox SET event=NULL, claim=NULL WHERE id=? AND claim=?')
        .run(id, claim);
    } catch (error) {
      if (error instanceof GraphInboxRejected) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          const update = this.db
            .prepare('UPDATE graph_inbox SET event=NULL,claim=NULL WHERE id=? AND claim=?')
            .run(id, claim);
          if (update.changes)
            this.db
              .prepare('INSERT INTO graph_rejections(id,reason) VALUES(?,?)')
              .run(id, error.reason);
          this.db.exec('COMMIT');
        } catch (failure) {
          this.db.exec('ROLLBACK');
          throw failure;
        }
        return true;
      }
      this.db
        .prepare('UPDATE graph_inbox SET claim=NULL, available_at=? WHERE id=? AND claim=?')
        .run(this.now() + 15_000, id, claim);
      throw error;
    }
    return true;
  }
}

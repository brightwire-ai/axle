// F29: a missed assistant event gets a control-bot notice, never worker prose.
import { eventFields } from './card-events.js';
import { nextResponderAction } from './mention-responders.js';

export function resultToken(text) {
  return /^RESULT:[ \t]*(PASS|FAIL)\b/m.exec(String(text || ''))?.[1] || null;
}

export class EventMissed {
  constructor({
    queue,
    audit,
    client,
    notifier,
    rules = [],
    hubSlug = 'hub',
    cardBaseUrl = '',
    enabled = false,
    now = Date.now,
    missAfterSeconds = 1800,
  }) {
    Object.assign(this, {
      queue,
      audit,
      client,
      notifier,
      rules,
      hubSlug,
      enabled,
      now,
      missAfterSeconds,
    });
    // A configured public Planka URL, never a URL from a worker comment.
    this.cardBaseUrl = /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9/_-]*)?$/i.test(cardBaseUrl)
      ? cardBaseUrl.replace(/\/$/, '')
      : '';
    this.running = false;
  }
  async sweep() {
    if (!this.enabled || this.running || !this.cardBaseUrl || !this.client || !this.notifier)
      return [];
    this.running = true;
    const missed = [];
    try {
      const health = await this.queue.healthMap();
      for (const row of await this.queue.listForSweep({ limit: 200 })) {
        if (row.kind !== 'event' || row.status !== 'pending') continue;
        const rule = this.rules.find((r) => r.name === row.rule);
        if (!rule?.responders?.length) continue;
        const age = this.now() - Date.parse(row.receivedAt);
        const exhausted = nextResponderAction(rule, row, health, this.now()).action === 'none';
        if (!(exhausted && age >= 120_000) && age < this.missAfterSeconds * 1000) continue;
        const fields = eventFields(row);
        if (!/^[a-z0-9_-]{1,80}$/i.test(fields.cardId || '')) continue;
        const doc = await this.client.call(this.hubSlug, 'planka_list_comments', {
          cardId: fields.cardId,
          limit: 100,
        });
        const reports = (doc?.comments || [])
          .filter((c) => c.shape === 'REPORT' || /^##[ \t]+REPORT\b/m.test(c.text || ''))
          .sort((a, b) => Date.parse(b.createdAt || b.at) - Date.parse(a.createdAt || a.at));
        const report = reports.find((c) => c.id === fields.commentId) || reports[0];
        const result = resultToken(report?.text);
        const { changed } = await this.queue.markMissed(row.postId);
        if (!changed) continue; // a claim/reply or another process won
        let delivered = false;
        // No RESULT token means nothing actionable to say; stay silent but terminal so the row cannot re-arm.
        if (result) {
          const link = `${this.cardBaseUrl}/cards/${encodeURIComponent(fields.cardId)}`;
          const message = `${report ? 'REPORT landed on' : 'Event waiting on'} ${link}; RESULT ${result}; the assistant has not picked it up yet`;
          try {
            const delivery = fields.origin?.rootId
              ? await this.notifier.postToRoot(fields.origin.rootId, message)
              : await this.notifier.post(message, { axle_event_missed: true });
            delivered = delivery?.ok === true;
          } catch {
            // Transport errors can contain remote/worker text; never copy them to audit.
          }
        }
        // Keep the reservation throughout the send so concurrent sweepers cannot post.
        // Persist explicit failures as pending for replay after restart. A crash before
        // this reset leaves the reservation terminal; a remote commit followed by a
        // transport error can duplicate on retry. This is not exactly-once delivery.
        if (result && !delivered) await this.queue.retryEventMissed(row.postId);
        await this.audit.append({
          slug: this.hubSlug,
          event: 'event.missed',
          actor: 'control-api',
          subject: row.postId,
          data: {
            cardId: fields.cardId,
            event: fields.event,
            result,
            origin: fields.origin,
            attempts: row.attempts || {},
            delivered,
          },
        });
        if (delivered) missed.push(row.postId);
      }
    } finally {
      this.running = false;
    }
    return missed;
  }
}

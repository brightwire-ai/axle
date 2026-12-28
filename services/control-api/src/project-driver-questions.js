// Explicit card question intents are delivered by the controller, not a model's
// direct chat tool. One outstanding fact per card; uncertain sends never retry blind.
import { createHash, randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { mattermostCall } from './chat.js';
import { HttpError } from './http.js';
import { threadRootFromCard } from './thread-loop.js';

const norm = (v) =>
  String(v || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const line = (text, key) => new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(text)?.[1]?.trim() || '';
const excluded = (card, p) => {
  const scope = [card.name, card._board?.name, card._board?.projectName].join(' ');
  return (p.routines?.overrides?.['project-driver']?.excluded_scope_terms || []).some(
    (t) =>
      t.trim() &&
      new RegExp(`(?:^|\\W)${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\W|$)`, 'i').test(scope),
  );
};
const EVENTS = new Set(['card.stall', 'check-run.failure', 'pr.green']);
export function questionIntent(text) {
  if (!/^## QUESTION\b/m.test(text || '') || line(text, 'delivery') !== 'controller') return null;
  const key = line(text, 'question_key'),
    workId = line(text, 'work_id'),
    question = line(text, 'question');
  if (
    !/^[A-Za-z0-9_.:-]{1,100}$/.test(key) ||
    !/^(routine|event):[a-z0-9]{24}$/.test(workId) ||
    question.length < 15 ||
    question.length > 1600 ||
    (question.match(/\?/g) || []).length !== 1
  ) {
    throw new HttpError(
      409,
      'question intent needs question_key, claimed work_id and one exact single-line question (15-1600 characters)',
    );
  }
  return { key, workId, question, answerPostId: line(text, 'resolves_answer_post_id') };
}
export class DriverQuestionStore {
  constructor(pool) {
    this.pool = pool;
  }
  async get(slug, cardId) {
    return (
      (
        await this.pool.query(
          'SELECT * FROM project_driver_questions WHERE slug=$1 AND card_id=$2',
          [slug, cardId],
        )
      ).rows[0] || null
    );
  }
  async insert(q) {
    await this.pool.query(
      `INSERT INTO project_driver_questions
      (id,slug,card_id,question_key,comment_id,work_id,origin_root_id,channel_name,message_hash,list_id,board_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(slug,card_id) DO NOTHING`,
      [
        q.id,
        q.slug,
        q.card_id,
        q.question_key,
        q.comment_id,
        q.work_id,
        q.origin_root_id,
        q.channel_name,
        q.message_hash,
        q.list_id,
        q.board_id,
      ],
    );
    return this.get(q.slug, q.card_id);
  }
  async replace(old, q) {
    const r = await this.pool.query(
      `UPDATE project_driver_questions SET id=$3,question_key=$4,comment_id=$5,work_id=$6,
      origin_root_id=$7,channel_name=$8,message_hash=$9,list_id=$10,board_id=$11,status='pending',post_id='',last_attempt_at=NULL,error_code='',created_at=now(),updated_at=now()
      WHERE slug=$1 AND card_id=$2 AND id=$12 AND status IN ('delivered','cancelled') RETURNING *`,
      [
        q.slug,
        q.card_id,
        q.id,
        q.question_key,
        q.comment_id,
        q.work_id,
        q.origin_root_id,
        q.channel_name,
        q.message_hash,
        q.list_id,
        q.board_id,
        old.id,
      ],
    );
    return r.rows[0] || this.get(q.slug, q.card_id);
  }
  async pending(slug) {
    return (
      await this.pool.query(
        `SELECT * FROM project_driver_questions WHERE slug=$1 AND (status='pending' OR (status='uncertain' AND last_attempt_at < now()-interval '60 seconds')
    OR (status='posting' AND last_attempt_at < now()-interval '60 seconds')) ORDER BY created_at LIMIT 100`,
        [slug],
      )
    ).rows;
  }
  async claim(q) {
    return (
      (
        await this.pool.query(
          `UPDATE project_driver_questions SET status='posting',last_attempt_at=now(),updated_at=now()
    WHERE id=$1 AND status=$2 AND (status<>'posting' OR last_attempt_at < now()-interval '60 seconds') RETURNING *`,
          [q.id, q.status],
        )
      ).rows[0] || null
    );
  }
  async note(q, status, { postId = '', rootId = q.origin_root_id, error = '' } = {}) {
    return (
      await this.pool.query(
        `UPDATE project_driver_questions SET status=$2,post_id=$3,origin_root_id=$4,error_code=$5,updated_at=now()
      WHERE id=$1 AND (status<>'delivered' OR $2='delivered') RETURNING *`,
        [q.id, status, postId, rootId, error],
      )
    ).rows[0];
  }
  async forWork(workId, slug) {
    return (
      await this.pool.query('SELECT * FROM project_driver_questions WHERE work_id=$1 AND slug=$2', [
        workId,
        slug,
      ])
    ).rows;
  }
  async list(slug) {
    return (
      await this.pool.query(
        `SELECT card_id, question_key, status, comment_id FROM project_driver_questions
      WHERE slug=$1 AND status <> 'cancelled'`,
        [slug],
      )
    ).rows;
  }
}
export class ProjectDriverQuestions {
  constructor({
    store,
    claims,
    planka,
    policy,
    transport,
    audit,
    slug = 'hub',
    now = Date.now,
    enabled = true,
    wake = queueMicrotask,
    cardBaseUrl = '',
    bindings = null,
  }) {
    Object.assign(this, {
      store,
      claims,
      planka,
      policy,
      transport,
      audit,
      slug,
      now,
      enabled,
      wake,
      cardBaseUrl,
      bindings,
    });
    this.running = false;
  }
  async currentPolicy() {
    if (!this.enabled) return null;
    const p = await this.policy.current();
    return p?.conventions?.project_driver_question_relay === true &&
      p.conventions.project_driver_24x7 === true &&
      p.conventions.project_driver_one_question_per_card === true &&
      p.routines?.overrides?.['project-driver'] &&
      !p.routines?.disabled?.includes('project-driver')
      ? p
      : null;
  }
  async card(cardId) {
    const doc = await this.planka.gateway('planka_get_card', { cardId });
    if (!doc?.item?.boardId) throw new HttpError(409, 'question card unavailable');
    const board = await this.planka.requireBoard(String(doc.item.boardId));
    if (/^\[ARCHIVED /i.test(board.name || ''))
      throw new HttpError(409, 'question board is archived');
    const summary = await this.planka.gateway('planka_board_summary', {
      boardId: String(doc.item.boardId),
    });
    const card = summary?.cards?.find((c) => String(c.id) === cardId);
    if (!card || !/^in\s*progress$/i.test(card.list || ''))
      throw new HttpError(409, 'question card is no longer In Progress');
    return {
      ...card,
      description: doc.item.description || '',
      _board: board,
      boardId: String(doc.item.boardId),
    };
  }
  async register({ run, card, comment, policy = null }) {
    const p = policy || (await this.currentPolicy());
    if (
      !this.enabled ||
      !this.transport ||
      !p?.conventions?.project_driver_question_relay ||
      !p.conventions.project_driver_24x7 ||
      !p.conventions.project_driver_one_question_per_card ||
      p.routines?.disabled?.includes('project-driver')
    )
      throw new HttpError(409, 'controller question delivery is not enabled');
    const intent = questionIntent(comment.text);
    if (!intent) throw new HttpError(409, 'question delivery intent missing');
    if (!Object.hasOwn(card, 'description')) card = await this.card(String(card.id));
    if (/(?:Bearer\s+[A-Za-z0-9_.-]{12,}|\b(?:sk-|ghp_)[A-Za-z0-9]{16,})/.test(intent.question))
      throw new HttpError(409, 'question must not contain credential values');
    for (const m of intent.question.matchAll(/(?:^|\s)@([A-Za-z0-9._-]+)/g))
      if (norm(m[1]) !== norm(p.handles.hub_admin))
        throw new HttpError(409, 'driver question may mention only the configured decider');
    if (excluded(card, p)) throw new HttpError(409, 'question is on excluded scope');
    const existing = await this.store.get(this.slug, String(card.id));
    const digest = hash(intent.question);
    if (existing?.question_key === intent.key && existing.status !== 'cancelled') {
      if (existing.message_hash !== digest)
        throw new HttpError(
          409,
          'question key already names a different fact; reuse its saved intent',
        );
      return existing;
    }
    if (
      run.status !== 'acked' ||
      intent.workId !== run.postId ||
      norm(comment.by) !== norm(p.handles?.hub_admin) ||
      !(Date.parse(comment.createdAt) >= Date.parse(run.slot || run.receivedAt)) ||
      !(
        (run.kind === 'routine' && run.routine === 'project-driver') ||
        (run.kind === 'event' &&
          EVENTS.has(run.caps?.event) &&
          run.caps?.cardId === String(card.id))
      )
    ) {
      throw new HttpError(
        409,
        'question intent needs this claimed driver work and its authenticated author',
      );
    }
    // A different fact cannot replace an outstanding question without a real
    // decider reply in that question's thread. This grants no scope approval.
    if (existing && existing.status !== 'cancelled') {
      if (existing.status !== 'delivered' || !intent.answerPostId)
        throw new HttpError(
          409,
          `one outstanding question already exists for this card: ${existing.question_key}`,
        );
      const thread = await this.transport.thread(existing.origin_root_id);
      const old = thread.posts.find((x) => x.id === existing.post_id),
        answer = thread.posts.find((x) => x.id === intent.answerPostId);
      const decider = await this.transport.decider(p.handles.hub_admin);
      if (!old || !answer || answer.user_id !== decider || answer.create_at <= old.create_at)
        throw new HttpError(
          409,
          'question resolution needs the actual decider answer in the saved thread',
        );
    }
    const q = {
      id: randomUUID(),
      slug: this.slug,
      card_id: String(card.id),
      question_key: intent.key,
      comment_id: String(comment.id),
      work_id: run.postId,
      origin_root_id:
        threadRootFromCard(card) ||
        /^(?:mattermost|post):([a-z0-9]{26})$/.exec(card.state?.origin || '')?.[1] ||
        existing?.origin_root_id ||
        '',
      channel_name: p.channels.ops,
      message_hash: digest,
      list_id: String(card.listId),
      board_id: String(card.boardId),
    };
    if (!q.origin_root_id && this.bindings) {
      const links = await this.bindings.forCard(q.card_id);
      if (links.length === 1) q.origin_root_id = links[0].rootId;
    }
    const saved = existing ? await this.store.replace(existing, q) : await this.store.insert(q);
    if (saved.question_key !== intent.key || saved.message_hash !== digest)
      throw new HttpError(409, 'another outstanding question won registration for this card');
    await this.audit.append({
      slug: this.slug,
      event: 'driver.question.intent',
      actor: 'control-api',
      subject: saved.id,
      data: {
        cardId: saved.card_id,
        key: saved.question_key,
        commentId: saved.comment_id,
        workId: run.postId,
        status: saved.status,
      },
    });
    // Delivery is asynchronous and observable. Registration never claims delivery.
    this.wake(() => this.flush().catch(() => {}));
    return saved;
  }
  async observe(principal, args) {
    const intent = questionIntent(args.text);
    if (!intent) return;
    const p = await this.currentPolicy();
    if (!p) return;
    const run = await this.claims.locate({ postId: intent.workId });
    if (!run || run.ackedBy !== actorOf(principal))
      throw new HttpError(409, 'question work is not claimed by this actor');
    const comments = (
      await this.planka.gateway('planka_list_comments', {
        cardId: args.cardId,
        all: true,
        limit: 200,
      })
    ).comments;
    const comment = comments
      ?.filter((c) => c.text === args.text)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (!comment) throw new HttpError(409, 'created question comment could not be reconciled');
    const q = await this.register({ run, card: await this.card(args.cardId), comment, policy: p });
    return { id: q.id, commentId: q.comment_id, key: q.question_key, status: q.status };
  }
  async evidence({ run, card, comment, policy }) {
    try {
      const q = await this.register({ run, card, comment, policy });
      return q.status === 'delivered' ? null : `question_delivery_${q.status}`;
    } catch (e) {
      return e instanceof HttpError ? e.message : 'question-delivery-unavailable';
    }
  }
  async verifyWork(run) {
    const rows = [...(await this.store.forWork(run.postId, this.slug))];
    const policy = await this.currentPolicy();
    if (policy && run.kind === 'event' && EVENTS.has(run.caps?.event) && run.caps?.cardId) {
      let card;
      try {
        card = await this.card(run.caps.cardId);
      } catch (e) {
        if (!(e instanceof HttpError) || !/no longer In Progress|archived/.test(e.message)) throw e;
      }
      if (card) {
        const comments =
          (
            await this.planka.gateway('planka_list_comments', {
              cardId: run.caps.cardId,
              all: true,
              limit: 200,
            })
          ).comments || [];
        for (const comment of comments) {
          // Untrusted card text cannot make unrelated work parse or deliver an intent.
          if (
            norm(comment.by) !== norm(policy.handles.hub_admin) ||
            line(comment.text || '', 'work_id') !== run.postId
          )
            continue;
          const intent = questionIntent(comment.text);
          if (intent) rows.push(await this.register({ run, card, comment, policy }));
        }
      }
    }
    const pending = [];
    for (const q of rows) {
      if (['delivered', 'cancelled'].includes(q.status)) continue;
      try {
        await this.card(q.card_id);
        pending.push(q);
      } catch (e) {
        if (!(e instanceof HttpError) || !/no longer In Progress|archived/.test(e.message))
          pending.push(q);
      }
    }
    if (pending.length)
      throw new HttpError(409, 'driver questions await verified controller delivery', {
        code: 'driver_question_delivery_pending',
        cards: pending.map((q) => ({ cardId: q.card_id, key: q.question_key, status: q.status })),
      });
  }
  async flush() {
    if (this.running) return;
    this.running = true;
    try {
      const policy = await this.currentPolicy();
      if (!policy || !this.transport) return;
      for (const old of await this.store.pending(this.slug)) {
        const q = await this.store.claim(old);
        if (!q) continue;
        let attempted = false;
        try {
          if (old.status !== 'pending' && q.origin_root_id) {
            const t = await this.transport.thread(q.origin_root_id),
              found = t.posts.find((p) => p.props?.axle_driver_question_id === q.id);
            if (found) {
              await this.delivered(q, found.id, t.rootId);
              continue;
            }
          }
          if (old.status !== 'pending' && !q.origin_root_id && this.transport.findInChannel) {
            const receipt = await this.transport.findInChannel(q.channel_name, q.id);
            if (receipt) {
              await this.delivered(q, receipt.id, receipt.rootId);
              continue;
            }
          }
          const card = await this.card(q.card_id);
          if (excluded(card, policy)) throw new Error('card-scope-changed');
          if (String(card.listId) !== q.list_id || String(card.boardId) !== q.board_id)
            throw new Error('card-scope-changed');
          const comments = (
            await this.planka.gateway('planka_list_comments', {
              cardId: q.card_id,
              all: true,
              limit: 200,
            })
          ).comments;
          const comment = comments?.find((c) => String(c.id) === q.comment_id),
            intent = comment && questionIntent(comment.text);
          if (
            !intent ||
            hash(intent.question) !== q.message_hash ||
            norm(comment.by) !== norm(policy.handles.hub_admin)
          )
            throw new Error('question-source-changed');
          const thread = q.origin_root_id ? await this.transport.thread(q.origin_root_id) : null;
          const found = thread?.posts.find((p) => p.props?.axle_driver_question_id === q.id);
          if (found) {
            await this.delivered(q, found.id, thread.rootId);
            continue;
          }
          if (old.status !== 'pending') {
            await this.store.note(q, 'uncertain', { error: 'receipt-not-found-no-blind-retry' });
            continue;
          }
          // One send only. A transport exception or ambiguous response enters
          // uncertain and can only reconcile a matching receipt, never resend.
          let receipt;
          attempted = true;
          try {
            receipt = await this.transport.post({
              thread,
              channelName: q.channel_name,
              message: `@${policy.handles.hub_admin} — ${intent.question}\n\nCard: ${String(card.name || '').replace(/@/g, '＠')} ${
                this.cardBaseUrl
                  ? // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
                    this.cardBaseUrl.replace(/\/$/, '') + '/cards/' + card.id
                  : // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
                    '(' + card.id + ')'
              }\nQuestion key: ${q.question_key}`,
              questionId: q.id,
            });
          } catch {
            await this.store.note(q, 'uncertain', { error: 'send-outcome-unknown' });
            continue;
          }
          if (!receipt?.id) {
            await this.store.note(q, 'uncertain', { error: 'send-receipt-missing' });
            continue;
          }
          await this.delivered(q, receipt.id, receipt.rootId);
        } catch (e) {
          const cancelled =
            old.status === 'pending' &&
            ((e instanceof HttpError && /no longer In Progress|archived/.test(e.message)) ||
              ['question-source-changed', 'card-scope-changed'].includes(e.message));
          await this.store.note(
            q,
            cancelled
              ? 'cancelled'
              : attempted
                ? 'uncertain'
                : old.status === 'pending'
                  ? 'pending'
                  : 'uncertain',
            { error: cancelled ? 'card-no-longer-active' : 'source-or-transport-unavailable' },
          );
        }
      }
    } finally {
      this.running = false;
    }
  }
  async delivered(q, postId, rootId) {
    await this.store.note(q, 'delivered', { postId, rootId });
    await this.audit.append({
      slug: this.slug,
      event: 'driver.question.delivered',
      actor: 'control-api',
      subject: q.id,
      data: {
        cardId: q.card_id,
        key: q.question_key,
        commentId: q.comment_id,
        workId: q.work_id,
        postId,
        rootId,
      },
    });
  }
}
export function driverQuestionTransport({ url, token, team, fetchImpl = fetch }) {
  if (!url || !token || !team) return null;
  let teamId;
  const call = async (method, path, body) => {
    const r = await mattermostCall({ url, token, method, path, body, fetchImpl });
    if (!r.ok) throw new Error('question-chat-unavailable');
    return r.body;
  };
  const channel = async (id) => {
    const c = await call('GET', `/channels/${encodeURIComponent(id)}`);
    teamId ||= (await call('GET', `/teams/name/${encodeURIComponent(team)}`)).id;
    if (c.team_id !== teamId) throw new Error('question-origin-outside-hub');
    return c;
  };
  return {
    findInChannel: async (name, id) => {
      const c = await call(
        'GET',
        `/teams/name/${encodeURIComponent(team)}/channels/name/${encodeURIComponent(name)}`,
      );
      await channel(c.id);
      const page = await call(
        'GET',
        `/channels/${encodeURIComponent(c.id)}/posts?page=0&per_page=200`,
      );
      const p = Object.values(page.posts || {}).find(
        (p) => p.props?.axle_driver_question_id === id,
      );
      return p ? { id: p.id, rootId: p.root_id || p.id } : null;
    },
    decider: async (name) => (await call('GET', `/users/username/${encodeURIComponent(name)}`)).id,
    thread: async (root) => {
      const post = await call('GET', `/posts/${encodeURIComponent(root)}`);
      const c = await channel(post.channel_id);
      const rootId = post.root_id || post.id;
      const t = await call('GET', `/posts/${encodeURIComponent(rootId)}/thread`);
      return { rootId, channelId: c.id, posts: Object.values(t.posts || {}) };
    },
    post: async ({ thread, channelName, message, questionId }) => {
      let c;
      if (thread) c = await channel(thread.channelId);
      else {
        c = await call(
          'GET',
          `/teams/name/${encodeURIComponent(team)}/channels/name/${encodeURIComponent(channelName)}`,
        );
        await channel(c.id);
      }
      const p = await call('POST', '/posts', {
        channel_id: c.id,
        ...(thread ? { root_id: thread.rootId } : {}),
        message,
        props: { from_axle: true, axle_thread_followup: true, axle_driver_question_id: questionId },
      });
      return { id: p.id, rootId: p.root_id || p.id };
    },
  };
}

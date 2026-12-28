// GitHub check transitions wake the same trusted driver as card.stall. No PR
// content becomes a prompt; only a real allowlisted card id reaches the queue.
import { cardEventRow } from './card-events.js';

export class ProjectDriverWakes {
  constructor({
    github,
    hubPlanka,
    queue,
    policy,
    repos = [],
    audit,
    slug = 'hub',
    now = Date.now,
  }) {
    Object.assign(this, { github, hubPlanka, queue, policy, repos, audit, slug, now });
    this.running = false;
  }
  async tick() {
    if (this.running || !this.github || !this.queue) return [];
    this.running = true;
    const emitted = [];
    try {
      const policy = await this.policy.current();
      if (
        !policy?.routines?.overrides?.['project-driver'] ||
        policy.routines.disabled?.includes('project-driver')
      )
        return [];
      for (const repo of this.repos) {
        // Page through the entire repository; an API failure is retried next tick.
        for (let page = 1; ; page++) {
          const pulls = await this.github.listPullRequests(repo, {
            state: 'open',
            perPage: 100,
            page,
          });
          for (const pr of pulls) {
            if (pr.draft || !pr.headSha) continue;
            const ids = [
              ...new Set(
                [...String(pr.body || '').matchAll(/\/cards\/(\d{1,32})\b/g)].map((m) => m[1]),
              ),
            ];
            if (!ids.length) continue;
            const checks = await this.github.commitChecks(repo, pr.headSha);
            const event =
              checks.failed > 0
                ? 'check-run.failure'
                : checks.total > 0 && checks.pending === 0
                  ? 'pr.green'
                  : null;
            if (!event) continue;
            for (const cardId of ids) {
              let card;
              try {
                const scope = await this.hubPlanka.requireCard(cardId);
                if (/^\[ARCHIVED\b/i.test(scope.board?.name || '')) continue;
                card = (await this.hubPlanka.gateway('planka_get_card', { cardId })).item;
              } catch {
                continue;
              } // Foreign/closed boards do not enter the driver queue.
              if (!card || card.isClosed) continue;
              // Origin is parsed from actual card STATE by the normal focused driver read.
              const row = cardEventRow({
                card: { id: cardId },
                boardId: card.boardId,
                commentId: `${repo}:${pr.number}:${pr.headSha}:${event}`,
                event,
                rule: 'PROJECT_DRIVER',
                now: this.now(),
              });
              const result = await this.queue.enqueueEvent(row);
              if (!result.postId || result.status === 'full')
                throw new Error('project driver queue full');
              emitted.push({ cardId, event, postId: result.postId });
              if (result.inserted)
                await this.audit.append({
                  slug: this.slug,
                  event: 'driver.wake',
                  actor: 'control-api',
                  subject: result.postId,
                  data: { cardId, repo, pr: pr.number, sha: pr.headSha, event },
                });
            }
          }
          if (pulls.length < 100) break;
        }
      }
      return emitted;
    } finally {
      this.running = false;
    }
  }
}

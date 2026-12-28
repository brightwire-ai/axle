/** Legacy raw-record HTTP transport plus opt-in specialist metadata transport; stdout stays enabled. */
import { readFileSync } from 'node:fs';
import type { AuditRecord } from './types.js';

export interface AuditSink {
  write(rec: AuditRecord): void;
}

export class StdoutAuditSink implements AuditSink {
  constructor(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    private readonly out: (line: string) => void = (l) => process.stdout.write(l + '\n'),
  ) {}
  write(rec: AuditRecord): void {
    this.out(JSON.stringify(rec));
  }
}

/** Existing generic transport contract: arbitrary URL, raw AuditRecord, optional bearer. */
export class HttpAuditSink implements AuditSink {
  private failures = 0;
  constructor(
    private readonly url: string,
    private readonly bearer: string | undefined = undefined,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  write(rec: AuditRecord): void {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.bearer) headers.authorization = `Bearer ${this.bearer}`;
    this.fetchImpl(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(rec),
      signal: AbortSignal.timeout(2000),
    })
      .then((r) => {
        if (!r.ok) this.failures += 1;
      })
      .catch(() => {
        this.failures += 1;
      });
  }
}

/** Project the validated gateway record, never its arguments, guards, workspace or tokens. */
export function specialistAuditProjection(rec: AuditRecord) {
  const pass = rec.passthrough;
  const drop = rec.actorDropped;
  if (!rec.tenant || (!pass && !drop)) return null;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const persona = /^[a-z][a-z0-9-]{0,40}$/;
  const id = /^[A-Za-z0-9._:@-]{1,128}$/;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const specialist = (pass || drop)!.specialist;
  if (
    !/^[a-z][a-z0-9-]{0,62}$/.test(rec.tenant) ||
    !uuid.test(rec.requestId) ||
    !persona.test(specialist)
  )
    return null;
  if (
    !Number.isInteger(rec.status) ||
    rec.status < 100 ||
    rec.status > 599 ||
    typeof rec.decision !== 'string' ||
    !/^(error|allow(?::[a-z-]{1,48})?|deny:[a-z-]{1,48})$/.test(rec.decision)
  )
    return null;
  if (
    !Number.isInteger(rec.sourceReadAttempts ?? 0) ||
    (rec.sourceReadAttempts ?? 0) < 0 ||
    (rec.sourceReadAttempts ?? 0) > 1000
  )
    return null;
  if (rec.persona && !persona.test(rec.persona)) return null;
  if (rec.actor && !uuid.test(rec.actor)) return null;
  if (
    pass &&
    (!rec.actor ||
      !id.test(pass.turn) ||
      !id.test(pass.sourceMessage) ||
      !['channel', 'delegated'].includes(pass.via))
  )
    return null;
  if (
    drop &&
    ![
      'passthrough-off',
      'spawned-worker',
      'no-turn-binding',
      'persona-mismatch',
      'expired',
      'ttl-too-long',
      'no-actor',
    ].includes(drop.reason)
  )
    return null;
  return {
    tenant: rec.tenant,
    requestId: rec.requestId,
    persona: rec.persona ?? null,
    specialist,
    actor: rec.actor ?? null,
    decision: rec.decision,
    status: rec.status,
    sourceReadAttempts: rec.sourceReadAttempts ?? 0,
    ...(pass
      ? { actorState: 'passed', via: pass.via, turn: pass.turn, sourceMessage: pass.sourceMessage }
      : // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        { actorState: drop!.reason === 'no-actor' ? 'no-actor' : 'dropped', reason: drop!.reason }),
  };
}

export class SpecialistHttpAuditSink implements AuditSink {
  private failures = 0;
  constructor(
    private readonly url: string,
    private readonly bearer: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly report: (line: string) => void = (line) => console.error(line),
  ) {}
  private failed(): void {
    this.failures += 1;
    if (this.failures === 1 || this.failures % 100 === 0)
      this.report(
        JSON.stringify({
          type: 'axle.audit-gap',
          failures: this.failures,
          message: 'specialist audit delivery failed; no retry',
        }),
      );
  }
  write(rec: AuditRecord): void {
    const data = specialistAuditProjection(rec);
    if (!data) {
      if (rec.passthrough || rec.actorDropped) this.failed();
      return;
    }
    try {
      void this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.bearer}` },
        body: JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.timeout(2000),
      })
        .then((r) => {
          if (!r.ok) this.failed();
        })
        .catch(() => this.failed());
    } catch {
      this.failed();
    }
  }
}

/** Explicit opt-in and a dedicated file, independent of the roster/hub credential. */
export function configuredSpecialistAuditSink(
  env: NodeJS.ProcessEnv,
  readToken: (path: string) => string = (path) => readFileSync(path, 'utf8'),
  report: (line: string) => void = (line) => console.error(line),
): SpecialistHttpAuditSink | null {
  if (!env.SPECIALIST_AUDIT_SINK_URL) return null;
  try {
    const url = new URL(env.SPECIALIST_AUDIT_SINK_URL);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/api/specialist-audit'
    )
      throw new Error();
    const bearer = env.SPECIALIST_AUDIT_TOKEN_FILE
      ? readToken(env.SPECIALIST_AUDIT_TOKEN_FILE).trim()
      : '';
    if (
      bearer.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(bearer) ||
      /^(axh_|axt_|axr_)/.test(bearer)
    )
      throw new Error();
    // This principal must never share a credential with another transport or roster read.
    for (const path of [env.AUDIT_SINK_TOKEN_FILE, env.SPECIALIST_ROSTER_TOKEN_FILE]) {
      if (path && (path === env.SPECIALIST_AUDIT_TOKEN_FILE || readToken(path).trim() === bearer))
        throw new Error();
    }
    if (env.HUB_TOKEN?.trim() === bearer) throw new Error();
    return new SpecialistHttpAuditSink(url.toString(), bearer, fetch, report);
  } catch {
    report(
      JSON.stringify({
        type: 'axle.audit-gap',
        message:
          'specialist HTTP audit disabled: valid ingest URL and dedicated token file required',
      }),
    );
    return null;
  }
}

export class MultiSink implements AuditSink {
  constructor(private readonly sinks: AuditSink[]) {}
  write(rec: AuditRecord): void {
    for (const s of this.sinks) {
      try {
        s.write(rec);
      } catch {
        /* a sink failure never fails the call */
      }
    }
  }
}

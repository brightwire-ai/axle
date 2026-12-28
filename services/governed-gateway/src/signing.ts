/**
 * Optional Ed25519 signature over the tenant header so MCP servers can verify
 * that X-Axle-Tenant was set by the gateway (defence in depth on top of the
 * NetworkPolicy that admits only gateway pods). Private key: Secret Manager
 * platform--governed-gateway--signing-key (PEM). Servers hold the public key.
 *
 * Header: X-Axle-Tenant-Signature: v1.<unix-ms>.<base64url(sig)> over
 *         "<tenant>\n<request-id>\n<unix-ms>", or, when the request carries a persona
 *         (X-Axle-Persona, plan C13), v2.<unix-ms>.<base64url(sig)> over
 *         "<tenant>\n<persona>\n<request-id>\n<unix-ms>". Servers accept v1 only without a
 *         persona header, so a persona can never travel unsigned.
 */
import { createPrivateKey, type KeyObject, sign } from 'node:crypto';

export class TenantSigner {
  private key: KeyObject;
  constructor(pem: string) {
    this.key = createPrivateKey(pem);
    if (this.key.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519');
  }
  sign(tenant: string, requestId: string, nowMs: number = Date.now()): string {
    const msg = Buffer.from(`${tenant}\n${requestId}\n${nowMs}`, 'utf8');
    const sig = sign(null, msg, this.key).toString('base64url');
    return `v1.${nowMs}.${sig}`;
  }
  /** v2: binds the persona to the tenant, request and time (plan C13). */
  signPersona(
    tenant: string,
    persona: string,
    requestId: string,
    nowMs: number = Date.now(),
  ): string {
    const msg = Buffer.from(`${tenant}\n${persona}\n${requestId}\n${nowMs}`, 'utf8');
    const sig = sign(null, msg, this.key).toString('base64url');
    return `v2.${nowMs}.${sig}`;
  }
  /**
   * a1: binds the Teams user's Entra object id to the tenant, request and time.
   * Separate from v1/v2 so a persona-less request can still carry an actor.
   */
  signActor(tenant: string, actor: string, requestId: string, nowMs: number = Date.now()): string {
    const msg = Buffer.from(`${tenant}\n${actor}\n${requestId}\n${nowMs}`, 'utf8');
    const sig = sign(null, msg, this.key).toString('base64url');
    return `a1.${nowMs}.${sig}`;
  }
  /**
   * a2: binds the hub-agent audit line and the fetch grant to the actor.
   * Empty strings are signed when that header is absent, so a grant cannot be
   * added or swapped after the gateway.
   */
  signActorScope(
    tenant: string,
    actor: string,
    requestId: string,
    audit: string,
    fetchGrant: string,
    nowMs: number = Date.now(),
  ): string {
    const msg = Buffer.from(
      `${tenant}\n${actor}\n${requestId}\n${nowMs}\n${audit}\n${fetchGrant}`,
      'utf8',
    );
    const sig = sign(null, msg, this.key).toString('base64url');
    return `a2.${nowMs}.${sig}`;
  }
  /** a4 binds an expiring private Office scope as well as the a2 fields. */
  signActorOffice(
    tenant: string,
    actor: string,
    requestId: string,
    audit: string,
    fetchGrant: string,
    office: string,
    nowMs: number = Date.now(),
  ): string {
    const msg = Buffer.from(
      `${tenant}\n${actor}\n${requestId}\n${nowMs}\n${audit}\n${fetchGrant}\n${office}`,
      'utf8',
    );
    return `a4.${nowMs}.${sign(null, msg, this.key).toString('base64url')}`;
  }
  /**
   * a3: a runtime specialist's per-turn passthrough (PRD website-module P10, D12). Binds the actor
   * to the specialist id, how the turn got it (channel or delegated), the turn id and the source
   * message id, so a connector can verify and audit all of them. Never used for a fleet persona.
   */
  signActorTurn(
    tenant: string,
    actor: string,
    specialist: string,
    via: string,
    turn: string,
    sourceMessage: string,
    requestId: string,
    nowMs: number = Date.now(),
  ): string {
    const msg = Buffer.from(
      `${tenant}\n${actor}\n${requestId}\n${nowMs}\n${specialist}\n${via}\n${turn}\n${sourceMessage}`,
      'utf8',
    );
    const sig = sign(null, msg, this.key).toString('base64url');
    return `a3.${nowMs}.${sig}`;
  }
  /**
   * h1: binds a Keycloak subject and email to the tenant, request and time.
   * Set only from a verified human-audience tenant JWT, never from a caller header.
   */
  signHuman(
    tenant: string,
    subject: string,
    email: string,
    requestId: string,
    nowMs: number = Date.now(),
  ): string {
    const msg = Buffer.from(`${tenant}\n${subject}\n${email}\n${requestId}\n${nowMs}`, 'utf8');
    const sig = sign(null, msg, this.key).toString('base64url');
    return `h1.${nowMs}.${sig}`;
  }
  /**
   * h2: binds actorKind (`human` | `autonomous`), human subject/email/sorted groups, and turnId to
   * the tenant, request, and time. Autonomous calls sign empty subject/email/groups/turnId so the
   * autonomous state cannot be stripped or escalated downstream.
   */
  signHumanV2(
    tenant: string,
    actorKind: 'human' | 'autonomous',
    subject: string,
    email: string,
    groupsCsv: string,
    turnId: string,
    requestId: string,
    nowMs: number = Date.now(),
  ): string {
    const msg = Buffer.from(
      `${tenant}\n${actorKind}\n${subject}\n${email}\n${groupsCsv}\n${turnId}\n${requestId}\n${nowMs}`,
      'utf8',
    );
    const sig = sign(null, msg, this.key).toString('base64url');
    return `h2.${nowMs}.${sig}`;
  }
}

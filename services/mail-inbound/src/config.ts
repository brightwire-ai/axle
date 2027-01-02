/**
 * Environment configuration for mail-inbound. Every value has a default except
 * MAIL_DOMAIN_SUFFIX and the Mailgun signing key, which fail the boot.
 * `summary()` is what the boot log prints: it never includes the signing key.
 */
import { readFileSync } from 'node:fs';

export interface Config {
  port: number;
  mailDomainSuffix: string;
  localpart: string;
  signingKey: string;
  tenantsDir: string;
  gatewayHookUrlTemplate: string;
  globalAllowedSenders: string[];
  maxPerSenderHour: number;
  maxPerTenantHour: number;
  maxTextChars: number;
  maxBodyBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  maxFields: number;
  maxFieldBytes: number;
  timestampSkewSeconds: number;
  attachmentBucketTemplate: string;
  attachmentPrefix: string;
  maxAttachmentBytes: number;
  gceMetadataUrl: string;
  gatewayTimeoutMs: number;
}

export const DEFAULT_GATEWAY_HOOK_URL_TEMPLATE =
  'http://gateway.spoke-{slug}.svc.cluster.local:3737/hooks/email';
export const DEFAULT_GCE_METADATA_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

function intEnv(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
  const raw = (env[name] ?? '').trim();
  if (!raw) return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.floor(n);
}

/** CSV of addresses or `@domain`, lowercased and trimmed; empty entries dropped. */
export function parseSenderList(csv: string | undefined): string[] {
  return (csv ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mailDomainSuffix = (env.MAIL_DOMAIN_SUFFIX ?? '').trim().toLowerCase().replace(/^\.+/, '');
  if (!mailDomainSuffix) throw new Error('MAIL_DOMAIN_SUFFIX is required');

  let signingKey = '';
  const keyFile = (env.MAILGUN_SIGNING_KEY_FILE ?? '').trim();
  if (keyFile) {
    try {
      signingKey = readFileSync(keyFile, 'utf8').trim();
    } catch {
      throw new Error('MAILGUN_SIGNING_KEY_FILE is set but could not be read');
    }
  } else {
    signingKey = (env.MAILGUN_SIGNING_KEY ?? '').trim();
  }
  if (!signingKey) throw new Error('MAILGUN_SIGNING_KEY_FILE or MAILGUN_SIGNING_KEY is required');

  return {
    port: intEnv(env, 'PORT', 8080),
    mailDomainSuffix,
    localpart: ((env.MAIL_INBOUND_LOCALPART ?? '').trim() || 'agents').toLowerCase(),
    signingKey,
    tenantsDir: (env.MAIL_INBOUND_TENANTS_DIR ?? '').trim() || '/etc/mail-inbound/tenants',
    gatewayHookUrlTemplate:
      (env.GATEWAY_HOOK_URL_TEMPLATE ?? '').trim() || DEFAULT_GATEWAY_HOOK_URL_TEMPLATE,
    globalAllowedSenders: parseSenderList(env.MAIL_INBOUND_ALLOWED_SENDERS),
    maxPerSenderHour: intEnv(env, 'MAIL_INBOUND_MAX_PER_SENDER_HOUR', 20),
    maxPerTenantHour: intEnv(env, 'MAIL_INBOUND_MAX_PER_TENANT_HOUR', 200),
    maxTextChars: intEnv(env, 'MAIL_INBOUND_MAX_TEXT_CHARS', 20000),
    maxBodyBytes: intEnv(env, 'MAIL_INBOUND_MAX_BODY_BYTES', 26214400),
    maxFileBytes: intEnv(env, 'MAIL_INBOUND_MAX_FILE_BYTES', 12582912),
    maxFiles: intEnv(env, 'MAIL_INBOUND_MAX_FILES', 10),
    maxFields: intEnv(env, 'MAIL_INBOUND_MAX_FIELDS', 200),
    maxFieldBytes: intEnv(env, 'MAIL_INBOUND_MAX_FIELD_BYTES', 1048576),
    timestampSkewSeconds: intEnv(env, 'MAIL_INBOUND_TIMESTAMP_SKEW_SECONDS', 300),
    attachmentBucketTemplate: (env.MAIL_INBOUND_ATTACHMENT_BUCKET_TEMPLATE ?? '').trim(),
    attachmentPrefix:
      env.MAIL_INBOUND_ATTACHMENT_PREFIX === undefined
        ? 'inbound-mail/'
        : env.MAIL_INBOUND_ATTACHMENT_PREFIX.trim(),
    maxAttachmentBytes: intEnv(env, 'MAIL_INBOUND_MAX_ATTACHMENT_BYTES', 10485760),
    gceMetadataUrl: (env.GCE_METADATA_URL ?? '').trim() || DEFAULT_GCE_METADATA_URL,
    gatewayTimeoutMs: intEnv(env, 'MAIL_INBOUND_GATEWAY_TIMEOUT_MS', 15000),
  };
}

/** Boot-log view of the config: no signing key, nothing secret. */
export function summary(c: Config): Record<string, unknown> {
  const { signingKey: _omit, ...rest } = c;
  return {
    ...rest,
    signingKeyConfigured: c.signingKey.length > 0,
    globalAllowedSenders: c.globalAllowedSenders.length,
    attachmentUploadEnabled: c.attachmentBucketTemplate.length > 0,
  };
}

/** Config loading: defaults, required values, key file, and a secret-free summary. */

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, parseSenderList, summary } from '../config.js';

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig({
      MAIL_DOMAIN_SUFFIX: 'axle.example.test',
      MAILGUN_SIGNING_KEY: 'k',
    } as NodeJS.ProcessEnv);
    assert.equal(c.port, 8080);
    assert.equal(c.localpart, 'agents');
    assert.equal(c.tenantsDir, '/etc/mail-inbound/tenants');
    assert.equal(
      c.gatewayHookUrlTemplate,
      'http://gateway.spoke-{slug}.svc.cluster.local:3737/hooks/email',
    );
    assert.deepEqual(c.globalAllowedSenders, []);
    assert.equal(c.maxPerSenderHour, 20);
    assert.equal(c.maxPerTenantHour, 200);
    assert.equal(c.maxTextChars, 20000);
    assert.equal(c.maxBodyBytes, 26214400);
    assert.equal(c.maxFileBytes, 12582912);
    assert.equal(c.maxFiles, 10);
    assert.equal(c.maxFields, 200);
    assert.equal(c.maxFieldBytes, 1048576);
    assert.equal(c.timestampSkewSeconds, 300);
    assert.equal(c.attachmentBucketTemplate, '');
    assert.equal(c.attachmentPrefix, 'inbound-mail/');
    assert.equal(c.maxAttachmentBytes, 10485760);
    assert.equal(
      c.gceMetadataUrl,
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    );
    assert.equal(c.gatewayTimeoutMs, 15000);
  });

  it('requires the domain suffix and a signing key', () => {
    assert.throws(
      () => loadConfig({ MAILGUN_SIGNING_KEY: 'k' } as NodeJS.ProcessEnv),
      /MAIL_DOMAIN_SUFFIX/,
    );
    assert.throws(
      () => loadConfig({ MAIL_DOMAIN_SUFFIX: 'example.test' } as NodeJS.ProcessEnv),
      /MAILGUN_SIGNING_KEY/,
    );
    assert.throws(
      () =>
        loadConfig({
          MAIL_DOMAIN_SUFFIX: 'example.test',
          MAILGUN_SIGNING_KEY_FILE: '/nonexistent/key',
        } as NodeJS.ProcessEnv),
      /could not be read/,
    );
  });

  it('reads the signing key from a file and keeps it out of the summary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-inbound-key-'));
    writeFileSync(join(dir, 'key'), 'file-key-value\n');
    const c = loadConfig({
      MAIL_DOMAIN_SUFFIX: 'Example.Test',
      MAILGUN_SIGNING_KEY_FILE: join(dir, 'key'),
      MAIL_INBOUND_ALLOWED_SENDERS: ' @Partner.example.test , a@example.test,,',
      MAIL_INBOUND_ATTACHMENT_BUCKET_TEMPLATE: 'example-project-{slug}-docs',
    } as NodeJS.ProcessEnv);
    assert.equal(c.signingKey, 'file-key-value');
    assert.equal(c.mailDomainSuffix, 'example.test');
    assert.deepEqual(c.globalAllowedSenders, ['@partner.example.test', 'a@example.test']);
    const s = summary(c);
    assert.equal('signingKey' in s, false);
    assert.equal(s.signingKeyConfigured, true);
    assert.equal(s.attachmentUploadEnabled, true);
    assert.equal(s.globalAllowedSenders, 2);
    assert.equal(JSON.stringify(s).includes('file-key-value'), false);
  });

  it('parseSenderList lowercases and drops empties', () => {
    assert.deepEqual(parseSenderList(undefined), []);
    assert.deepEqual(parseSenderList('A@B.Test, ,@C.Test'), ['a@b.test', '@c.test']);
  });
});

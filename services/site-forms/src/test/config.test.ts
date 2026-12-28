import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_PER_CLIENT_HOUR,
  DEFAULT_MAX_PER_FORM_HOUR,
  loadCatalog,
  loadConfig,
  summary,
} from '../config.js';

describe('loadConfig', () => {
  it('defaults to five per client, thirty per form, and no trusted header', () => {
    const cfg = loadConfig({});
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.maxPerClientHour, DEFAULT_MAX_PER_CLIENT_HOUR);
    assert.equal(cfg.maxPerClientHour, 5);
    assert.equal(cfg.maxPerFormHour, DEFAULT_MAX_PER_FORM_HOUR);
    assert.equal(cfg.maxPerFormHour, 30);
    assert.equal(cfg.maxBodyBytes, DEFAULT_MAX_BODY_BYTES);
    assert.deepEqual(cfg.trustedCidrs, []);
    assert.equal(cfg.configFile, '');
  });

  it('rejects an invalid trusted CIDR and an empty list stays empty', () => {
    assert.throws(() => loadConfig({ SITE_FORMS_TRUSTED_CIDRS: 'not-a-cidr' }), /trusted CIDR/);
    const cfg = loadConfig({ SITE_FORMS_TRUSTED_CIDRS: '' });
    assert.deepEqual(cfg.trustedCidrs, []);
  });

  it('reads tenants from the config file and the boot summary omits the mailbox', () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-forms-'));
    const file = join(dir, 'forms.json');
    try {
      writeFileSync(
        file,
        JSON.stringify({
          trustedCidrs: ['35.191.0.0/16'],
          tenants: [
            {
              slug: 'alpha',
              enabled: true,
              forms: [
                {
                  id: 'contact',
                  origins: ['https://www.example.test'],
                  mailbox: 'inbox@example.test',
                  store: 'twenty',
                },
                {
                  id: 'contact-dev',
                  origins: ['https://site-dev.alpha.example.test'],
                  store: 'bucket',
                },
              ],
            },
            {
              slug: 'beta',
              enabled: false,
              forms: [{ id: 'contact', origins: ['https://www.example.test'] }],
            },
          ],
        }),
      );
      const cfg = loadConfig({ SITE_FORMS_CONFIG_FILE: file });
      assert.deepEqual(cfg.trustedCidrs, ['35.191.0.0/16']);
      const cat = loadCatalog(file);
      assert.equal(cat.ok, true);
      if (!cat.ok) return;
      const dev = cat.catalog.tenants[0]?.forms.find((f) => f.id === 'contact-dev');
      assert.equal(dev?.mailbox, '');
      assert.deepEqual(dev?.origins, ['https://site-dev.alpha.example.test']);
      const boot = JSON.stringify(summary(cfg, cat.catalog));
      assert.equal(boot.includes('inbox@example.test'), false);
      assert.equal(boot.includes('contact-dev'), true);
      assert.equal(boot.includes('alpha'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

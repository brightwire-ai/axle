import { describe, expect, it } from 'vitest';
import { credentialSecretName } from '../integrations/credential-catalog';
import {
  formatCheckedAt,
  MERCURY_READONLY,
  MERCURY_TOKEN_KEY,
  mercuryConfirmBody,
  mercuryPreviewBody,
  readMercuryAnswer,
  scrubProbeText,
} from '../integrations/mercury';

const SENTINEL = 'secret-token-fixture-SHOULD-NOT-SHOW-99';

describe('Mercury credential write', () => {
  it('names only MERCURY_BANK_TOKEN', () => {
    expect(mercuryPreviewBody()).toEqual({
      step: 'preview',
      server: 'mercury',
      keys: ['MERCURY_BANK_TOKEN'],
    });
    const body = mercuryConfirmBody(SENTINEL, 'cnf_00000000000000000000000000000001');
    expect(body.step).toBe('confirm');
    expect(body.server).toBe('mercury');
    expect(Object.keys(body.values)).toEqual([MERCURY_TOKEN_KEY]);
    expect(Object.keys(body.confirmationIds)).toEqual([MERCURY_TOKEN_KEY]);
    expect(JSON.stringify(body)).not.toContain('MERCURY_API_TOKEN');
    expect(credentialSecretName('mercury', 'acme', MERCURY_TOKEN_KEY)).toBe(
      'int--mercury--acme--MERCURY_BANK_TOKEN',
    );
  });
});

describe('Mercury answer redaction', () => {
  it('keeps status and drops token fields and token-shaped detail', () => {
    const view = readMercuryAnswer({
      permitted: true,
      status: 'healthy',
      pass: true,
      checkedAt: '2026-12-07T12:05:00.000Z',
      detail: `refused ${SENTINEL}`,
      token: SENTINEL,
      authorization: `Bearer ${SENTINEL}`,
      value: SENTINEL,
    });
    expect(view).toEqual({
      permitted: true,
      status: 'healthy',
      checkedAt: '2026-12-07T12:05:00.000Z',
      detail: 'refused [redacted]',
      pass: true,
    });
    expect(JSON.stringify(view)).not.toContain(SENTINEL);
    expect(readMercuryAnswer({ permitted: false, configured: true }).permitted).toBe(false);
    expect(readMercuryAnswer({ configured: true }).status).toBe('configured');
    expect(readMercuryAnswer({ pass: false }).status).toBe('error');
    expect(
      scrubProbeText('mercury_status passed. The read-only token is present for this workspace.'),
    ).toBe('mercury_status passed. The read-only token is present for this workspace.');
    expect(MERCURY_READONLY).toMatch(/accounts, transactions, and statements/);
    expect(MERCURY_READONLY).toMatch(/cannot move money/);
    expect(formatCheckedAt('2026-12-07T12:05:00.000Z')).toBe('2026-12-07 12:05 UTC');
    expect(formatCheckedAt('not-a-time')).toBeNull();
  });
});

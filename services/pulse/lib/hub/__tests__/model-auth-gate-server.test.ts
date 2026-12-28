import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Regression (2026-10-08, hub /models "Something went wrong", digest 3436754978): the hub pages called
// modelAuthGate() during the server render while it lived in the "use client" view module, which Next refuses at
// runtime. The gate must come from the server-safe lib module, and that module must not be a client module.
const root = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('model-auth gate is server-safe', () => {
  it('lib/hub/model-auth-gate.ts is not a client module', () => {
    expect(read('lib/hub/model-auth-gate.ts')).not.toMatch(/^\s*["']use client["']/m);
  });
  for (const page of ['app/models/page.tsx', 'app/fleet/[slug]/page.tsx']) {
    it(`${page} imports modelAuthGate from the server-safe module`, () => {
      const src = read(page);
      expect(src).toContain("import { modelAuthGate } from '@/lib/hub/model-auth-gate'");
      expect(src).not.toMatch(/import \{[^}]*\bmodelAuthGate\b[^}]*\} from '@\/components\//);
    });
  }
});

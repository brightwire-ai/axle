import { describe, expect, it } from 'vitest';

// Step 0: prove the Vitest runner + @/* path alias resolve before we build features.
describe('test harness', () => {
  it('runs', () => {
    expect(1 + 1).toBe(2);
  });

  it('resolves the @/* alias', async () => {
    const mod = await import('@/lib/dashboards/types');
    // types.ts has no runtime exports, but a successful import proves alias resolution.
    expect(mod).toBeDefined();
  });
});

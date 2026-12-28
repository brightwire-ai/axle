import { defineConfig } from 'vitest/config';
import base from './vitest.config';

/** Browser layout checks under e2e/ (not part of `npm test`): see e2e/hub-mobile.e2e.tsx. */
export default defineConfig({
  ...base,
  test: { ...base.test, include: ['e2e/**/*.e2e.tsx'], fileParallelism: false },
});

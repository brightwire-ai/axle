import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    '.next/**',
    'out/**',
    'build/**',
    'next-env.d.ts',
    'public/**',
    'docs/**',
  ]),
  {
    // Pragmatic downgrades so the lint gate can stay ENABLED in CI without
    // forcing risky type changes into infra-glue code. These stay visible as
    // warnings; real bugs (unescaped entities, require-imports, etc.) remain errors.
    rules: {
      // K8s/Vega/DuckDB response shapes are dynamically typed; `any` is pragmatic
      // glue. Keep visible, don't block builds.
      '@typescript-eslint/no-explicit-any': 'warn',
      // Fires on setState calls inside async fetch handlers run from useEffect
      // (the standard data-fetching pattern). The rule targets SYNCHRONOUS setState
      // in effects; post-await updates here are false positives. Keep visible.
      'react-hooks/set-state-in-effect': 'warn',
    },
  },
]);

export default eslintConfig;

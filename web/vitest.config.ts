import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { pgSkipNoticeReporter } from './lib/__tests__/pgTestHelper';

export default defineConfig({
  // Same alias as tsconfig.json, so routes that import "@/..." can be loaded in tests.
  resolve: { alias: { '@': fileURLToPath(new URL('./', import.meta.url)) } },
  test: {
    include: ['**/__tests__/*.test.ts'],
    exclude: ['**/node_modules/**'],
    reporters: ['default', pgSkipNoticeReporter()],
  },
});

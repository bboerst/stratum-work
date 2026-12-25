import type { Reporter, TestModule } from 'vitest/node';

const PG_TEST_FILE = /(?:^|\/)pg[^/]*\.test\.ts$/;

function isRequired(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

/**
 * Returns true when PG_TEST_HOST is configured. When PG_TEST_HOST is unset and
 * REQUIRE_PG_TESTS is truthy (e.g. REQUIRE_PG_TESTS=1), throws instead of
 * letting Postgres-backed suites skip silently.
 */
export function isPgTestEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.PG_TEST_HOST) return true;
  if (isRequired(env.REQUIRE_PG_TESTS)) {
    throw new Error(
      'REQUIRE_PG_TESTS is set but PG_TEST_HOST is unset; run `npm run test:pg` (from web/) or configure PG_TEST_*.'
    );
  }
  return false;
}

/**
 * Prints a single one-line notice at the end of a Vitest run when PG_TEST_HOST
 * is unset and one or more Postgres-backed pg*.test.ts files were skipped.
 */
export function pgSkipNoticeReporter(
  env: Record<string, string | undefined> = process.env,
  log: (line: string) => void = console.log,
): Reporter {
  return {
    onTestRunEnd(testModules: ReadonlyArray<TestModule>) {
      if (env.PG_TEST_HOST) return;
      let skippedFiles = 0;
      let skippedTests = 0;
      for (const mod of testModules) {
        if (!PG_TEST_FILE.test(mod.relativeModuleId)) continue;
        let modSkipped = 0;
        for (const testCase of mod.children.allTests('skipped')) {
          void testCase;
          modSkipped += 1;
        }
        if (modSkipped > 0 || mod.state() === 'skipped') {
          skippedFiles += 1;
          skippedTests += modSkipped;
        }
      }
      if (skippedFiles === 0) return;
      const filesLabel = skippedFiles === 1 ? 'file' : 'files';
      const testsLabel = skippedTests === 1 ? 'test' : 'tests';
      log(
        `Note: skipped ${skippedTests} Postgres-backed ${testsLabel} across ${skippedFiles} ${filesLabel} because PG_TEST_HOST is unset — run \`npm run test:pg\` to verify them.`
      );
    },
  };
}

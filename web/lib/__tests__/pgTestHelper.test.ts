import { describe, expect, it } from 'vitest';
import type { TestModule } from 'vitest/node';
import { isPgTestEnabled, pgSkipNoticeReporter } from './pgTestHelper';

function fakeModule(relativeModuleId: string, state: 'passed' | 'skipped', skippedCount: number): TestModule {
  return {
    relativeModuleId,
    state: () => state,
    children: {
      *allTests(filter?: string) {
        if (filter !== 'skipped') return;
        for (let i = 0; i < skippedCount; i += 1) {
          yield {} as never;
        }
      },
    },
  } as unknown as TestModule;
}

describe('isPgTestEnabled', () => {
  it('returns true when PG_TEST_HOST is set', () => {
    expect(isPgTestEnabled({ PG_TEST_HOST: '127.0.0.1' })).toBe(true);
    expect(isPgTestEnabled({ PG_TEST_HOST: 'pg', REQUIRE_PG_TESTS: '1' })).toBe(true);
  });

  it('returns false when PG_TEST_HOST is unset and REQUIRE_PG_TESTS is unset or falsy', () => {
    expect(isPgTestEnabled({})).toBe(false);
    expect(isPgTestEnabled({ REQUIRE_PG_TESTS: '' })).toBe(false);
    expect(isPgTestEnabled({ REQUIRE_PG_TESTS: '0' })).toBe(false);
    expect(isPgTestEnabled({ REQUIRE_PG_TESTS: 'false' })).toBe(false);
  });

  it('throws loudly when REQUIRE_PG_TESTS is truthy and PG_TEST_HOST is unset', () => {
    expect(() => isPgTestEnabled({ REQUIRE_PG_TESTS: '1' })).toThrow(/npm run test:pg/);
    expect(() => isPgTestEnabled({ REQUIRE_PG_TESTS: 'true' })).toThrow(/PG_TEST_HOST/);
  });
});

describe('pgSkipNoticeReporter', () => {
  it('logs a single concise notice when pg*.test.ts files are skipped without PG_TEST_HOST', () => {
    const lines: string[] = [];
    const reporter = pgSkipNoticeReporter({}, line => lines.push(line));
    reporter.onTestRunEnd?.(
      [
        fakeModule('lib/__tests__/pgForks.test.ts', 'skipped', 12),
        fakeModule('lib/__tests__/pgTx.test.ts', 'skipped', 4),
        fakeModule('lib/__tests__/pgMapping.test.ts', 'passed', 0),
        fakeModule('lib/__tests__/homeTable.test.ts', 'passed', 0),
      ],
      [],
      'passed',
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('16 Postgres-backed tests across 2 files');
    expect(lines[0]).toContain('npm run test:pg');
  });

  it('logs nothing when PG_TEST_HOST is set or no pg tests were skipped', () => {
    const withHost: string[] = [];
    pgSkipNoticeReporter({ PG_TEST_HOST: '127.0.0.1' }, line => withHost.push(line)).onTestRunEnd?.(
      [fakeModule('lib/__tests__/pgForks.test.ts', 'skipped', 1)],
      [],
      'passed',
    );
    expect(withHost).toEqual([]);

    const noSkips: string[] = [];
    pgSkipNoticeReporter({}, line => noSkips.push(line)).onTestRunEnd?.(
      [
        fakeModule('lib/__tests__/pgMapping.test.ts', 'passed', 0),
        fakeModule('lib/__tests__/homeTable.test.ts', 'passed', 0),
      ],
      [],
      'passed',
    );
    expect(noSkips).toEqual([]);
  });
});

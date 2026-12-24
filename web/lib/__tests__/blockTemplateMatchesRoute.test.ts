import { afterEach, describe, expect, it, vi } from 'vitest';

const H_ACTIVE = 'aa'.repeat(32);
const H_STALE = 'bb'.repeat(32);

function clearRouteCache() {
  delete (globalThis as { __blockTemplateMatches?: unknown }).__blockTemplateMatches;
}

describe('/api/block-template-matches pre-migration fallback (#463)', () => {
  afterEach(() => {
    clearRouteCache();
    vi.resetModules();
    vi.doUnmock('../db/blocks');
    vi.doUnmock('../db/block-template-matches');
    vi.doUnmock('../blockCreditRead');
  });

  async function loadRoute(staleErr?: unknown, staleRowsErr?: unknown) {
    clearRouteCache();
    vi.resetModules();
    vi.doMock('../db/blocks', () => ({
      enableHistoricalData: true,
      getHighestBlock: vi.fn(async () => ({ height: 980_000 })),
    }));
    vi.doMock('../db/block-template-matches', () => ({
      getMatchBlocks: vi.fn(async () => [{
        block_hash: H_ACTIVE, pool: 'ActivePool', seen_ms: '1000000', branches: 3, coinbase_known: true,
      }]),
      getMatchRows: vi.fn(async () => [{
        block_hash: H_ACTIVE, pool: 'ActivePool', conn: 1, source_id: 1, first_us: '999000000',
        timing: true, n_rows: '1', branches: 3, match_depth: 3, full_match: true,
        coinbase_prefix: true, coinbase_suffix: true, coinbase_layout: true,
      }]),
      getStaleMatchBlocks: staleErr
        ? vi.fn(async () => { throw staleErr; })
        : vi.fn(async () => [{
          block_hash: H_STALE, pool: 'StalePool', seen_ms: null, branches: 3, coinbase_known: true,
          full_block: true, header_source: 'node',
        }]),
      getStaleMatchRows: staleRowsErr
        ? vi.fn(async () => { throw staleRowsErr; })
        : vi.fn(async () => []),
      getFirstLatencies: vi.fn(async () => []),
    }));
    vi.doMock('../blockCreditRead', () => ({
      getHeightBlockCredits: vi.fn(async () => new Map()),
    }));
    return (await import('../../app/api/block-template-matches/route')).GET;
  }

  it.each(['42703', '42883', '42P01'])('returns HTTP 200 with active blocks and stale_blocks: [] when getStaleMatchBlocks fails with PG %s', async (code) => {
    const GET = await loadRoute(Object.assign(new Error(`pg ${code}`), { code }));
    const res = await GET(new Request('http://localhost/api/block-template-matches?height=974400'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.blocks).toHaveLength(1);
    expect(body.blocks[0]).toMatchObject({ hash: H_ACTIVE, pool: 'ActivePool', state: 'verified' });
    expect(body.stale_blocks).toEqual([]);
  });

  it('returns HTTP 200 with active blocks and stale_blocks: [] when getStaleMatchRows fails with PG 42883', async () => {
    const GET = await loadRoute(undefined, Object.assign(new Error('undefined function'), { code: '42883' }));
    const res = await GET(new Request('http://localhost/api/block-template-matches?height=974400'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.blocks).toHaveLength(1);
    expect(body.stale_blocks).toEqual([]);
  });

  it('still returns HTTP 500 on unexpected database errors', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const GET = await loadRoute(Object.assign(new Error('connection lost'), { code: '08006' }));
      const res = await GET(new Request('http://localhost/api/block-template-matches?height=974400'));
      expect(res.status).toBe(500);
    } finally {
      errSpy.mockRestore();
    }
  });
});

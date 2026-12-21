/**
 * /api/block-coinbase against a mocked read: disabled history touches no database, the height is validated, the
 * stored rows are served as { hash, txid, coinbase }, one read per height while cached, and a failure isn't kept.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadRoute({ historical = true, fail = false } = {}) {
  vi.resetModules();
  delete (globalThis as { __blockCoinbase?: unknown }).__blockCoinbase;
  const state = { fail };
  const getBlockCoinbases = vi.fn(async (height: number) => {
    if (state.fail) throw new Error('statement timeout');
    return [{ block_hash: 'aa'.repeat(32), txid: 'bb'.repeat(32), coinbase: `01${height}` }, { block_hash: 'cc'.repeat(32), txid: null, coinbase: null }];
  });
  vi.doMock('../db/blocks', () => ({ enableHistoricalData: historical, getHighestBlock: vi.fn(async () => ({ height: 1000 })) }));
  vi.doMock('../db/block-coinbase', () => ({ getBlockCoinbases }));
  const route = await import('../../app/api/block-coinbase/route');
  const get = (qs: string) => route.GET(new Request(`http://localhost/api/block-coinbase${qs}`));
  return { get, getBlockCoinbases, state };
}

afterEach(() => {
  vi.doUnmock('../db/blocks');
  vi.doUnmock('../db/block-coinbase');
});

describe('GET /api/block-coinbase', () => {
  it('disabled history: no read', async () => {
    const { get, getBlockCoinbases } = await loadRoute({ historical: false });
    expect(await (await get('?height=5')).json()).toEqual({ enabled: false });
    expect(getBlockCoinbases).not.toHaveBeenCalled();
  });

  it('validates the height', async () => {
    const { get, getBlockCoinbases } = await loadRoute();
    for (const q of ['', '?height=0', '?height=-1', '?height=1e3', '?height=1234567890']) expect((await get(q)).status).toBe(400);
    expect(getBlockCoinbases).not.toHaveBeenCalled();
  });

  it('serves the stored rows, one read per height while cached', async () => {
    const { get, getBlockCoinbases } = await loadRoute();
    const res = await get('?height=990');
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await res.json()).toEqual({
      height: 990,
      blocks: [{ hash: 'aa'.repeat(32), txid: 'bb'.repeat(32), coinbase: '01990' }, { hash: 'cc'.repeat(32), txid: null, coinbase: null }],
    });
    await get('?height=990');
    expect(getBlockCoinbases).toHaveBeenCalledTimes(1);
  });

  it('a failed read is a 500 and is not kept', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { get, getBlockCoinbases, state } = await loadRoute({ fail: true });
    expect((await get('?height=990')).status).toBe(500);
    state.fail = false;
    expect((await get('?height=990')).status).toBe(200);
    expect(getBlockCoinbases).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});

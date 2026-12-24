/**
 * /api/template-providers/evidence against a mocked read: the epoch it answers for (the last full one by default),
 * 400 for another value, 404 with historical data disabled (no database touched), while nothing is counted and before
 * the migration, every pool counted (POOL_BLACKLIST hides live work only), and how long a response may be cached.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EPOCH_BLOCKS } from '../templateProviders';
import { E, smallEpoch } from './providersEvidenceFixture';

const TIP = (E + 1) * EPOCH_BLOCKS + 700;

async function load(o: { historical?: string; read?: ReturnType<typeof vi.fn> } = {}) {
  vi.resetModules();
  delete (globalThis as { __providersEvidence?: unknown }).__providersEvidence;
  process.env.ENABLE_HISTORICAL_DATA = o.historical ?? 'true';
  process.env.POOL_BLACKLIST = 'PoolA, FrontD';
  const read = o.read ?? vi.fn(async (epoch: number) =>
    (epoch === E ? smallEpoch() : epoch === E + 1 ? smallEpoch({ heights: 600, blocks: 700, epoch }) : null));
  const tip = vi.fn().mockResolvedValue(TIP);
  vi.doMock('../db/template-providers', () => ({ getEpochEvidenceInputs: read }));
  vi.doMock('../db/unknown-parents', () => ({ getBestTipHeight: tip }));
  const route = await import('../../app/api/template-providers/evidence/route');
  const get = async (q = '') => {
    const res = await route.GET(new Request(`http://localhost/api/template-providers/evidence${q}`));
    return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
  };
  return { get, read, tip };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('../db/template-providers');
  vi.doUnmock('../db/unknown-parents');
  delete process.env.POOL_BLACKLIST;
  process.env.ENABLE_HISTORICAL_DATA = 'true';
});

describe('/api/template-providers/evidence', () => {
  it('404 with historical data disabled, without a read', async () => {
    const { get, read, tip } = await load({ historical: 'false' });
    expect((await get()).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    expect(tip).not.toHaveBeenCalled();
  });

  it('answers for the last full epoch by default, the current one or a number', async () => {
    const { get } = await load();
    const last = await get();
    expect(last.status).toBe(200);
    expect(last.body).toMatchObject({ epoch: E, first_height: E * 2016, last_height: E * 2016 + 2015, heights_counted: 2016,
      blocks: 2016, complete: true, tip_height: TIP, share_min: 0.8, sets_min: 5, pair_fields: ['a', 'b', 'shared', 'share'] });
    expect(typeof last.body.generated_at).toBe('number');
    expect(Object.keys(last.body).sort()).toEqual(['blocks', 'coalition', 'complete', 'epoch', 'first_block_ms', 'first_height', 'generated_at',
      'heights_counted', 'last_block_ms', 'last_height', 'nodes', 'other_blocks', 'pair_fields', 'pairs', 'providers', 'read_me', 'sets_min',
      'share_min', 'tip_height']);
    // read_me comes first, so a tool that summarises the JSON keeps it
    expect(Object.keys(last.body)[0]).toBe('read_me');
    expect(last.body.read_me.join(' ')).toMatch(/\/llms\/providers/);
    expect((await get('?epoch=last')).body).toEqual(last.body);
    expect((await get(`?epoch=${E}`)).body).toEqual(last.body);
    const current = await get('?epoch=current');
    expect(current.body).toMatchObject({ epoch: E + 1, heights_counted: 600, blocks: 700, complete: false });
  });

  it('counts every pool (POOL_BLACKLIST hides live work only), as /api/template-providers does', async () => {
    const { get, read } = await load();
    const { body } = await get();
    expect(read).toHaveBeenCalledWith(E, []);
    expect(body.nodes.map((n: { feed: string }) => n.feed)).toEqual(expect.arrayContaining(['PoolA', 'FrontD']));
  });

  it('400 for an epoch that is neither a number, current nor last', async () => {
    const { get, read } = await load();
    for (const q of ['?epoch=now', '?epoch=-1', '?epoch=484.5', '?epoch=6e']) expect((await get(q)).status, q).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });

  it('404 while the epoch has nothing counted, or hasn\'t begun', async () => {
    const { get } = await load();
    expect((await get(`?epoch=${E - 1}`)).status).toBe(404);
    expect((await get(`?epoch=${E + 2}`)).status).toBe(404);
    const early = await load({ read: vi.fn(async (epoch: number) => (epoch === E ? smallEpoch() : null)) });
    const res = await early.get('?epoch=current');           // the current epoch's first two hours
    expect(res.status).toBe(404);
    expect(res.body.error).toContain('epoch current');
  });

  it('404 before the migration has created the tables, 500 for another failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const missing = Object.assign(new Error('relation "template_set_heights" does not exist'), { code: '42P01' });
    expect((await (await load({ read: vi.fn().mockRejectedValue(missing) })).get()).status).toBe(404);
    expect((await (await load({ read: vi.fn().mockRejectedValue(new Error('timeout')) })).get()).status).toBe(500);
  });

  it('lets a complete epoch asked for by number be cached for an hour, anything else for a minute', async () => {
    const { get } = await load();
    expect((await get(`?epoch=${E}`)).cache).toBe('public, max-age=3600');
    expect((await get('?epoch=last')).cache).toBe('public, max-age=60');      // "last" moves on with the tip
    expect((await get()).cache).toBe('public, max-age=60');
    expect((await get(`?epoch=${E + 1}`)).cache).toBe('public, max-age=60');  // provisional
  });
});

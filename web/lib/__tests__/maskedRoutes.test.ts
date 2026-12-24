/**
 * No raw extranonce1 leaves the web (#105), and no account name listed in COINBASE_REDACT: every route that serves
 * templates, and the live stream, against mocked databases / RabbitMQ with synthetic templates. Each check searches
 * the whole response text for the raw values, so derived fields (coinbaseRaw, ASCII text) are covered too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMasker, resetConnectionMaskForTests } from '../connectionMask';
import { H, hashOf, scenario, seenAt } from './heightDigestSynthetic';

const KEY = 'route-test-key';
const mask = createMasker(KEY);
const NOW_MS = Date.now();
const tsHex = (ms: number) => (BigInt(ms) * BigInt(1_000_000)).toString(16);

// Distinctive synthetic values, so a match in the output can only be a leak.
const RAW = { PoolA: 'f00dfacecafe1234', PoolB: '5eed5eed' } as const;

// A minimal coinbase (version 1, one input with a 4-byte height push, one output), split around extranonce1.
const COINBASE1 = '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff' + '18' + '03a08601';
const COINBASE2 = 'ffffffff0100f2052a01000000016a00000000';

// PoolA's coinbase names the collector's account in its text, as some pools' do; COINBASE_REDACT lists it.
const ACCOUNT = 'acct-poola';
const hexOf = (text: string) => Buffer.from(text, 'latin1').toString('hex');
const TAG = `/PoolA/Mined by ${ACCOUNT}/`;
const TAG_SERVED = `/PoolA/Mined by ${'*'.repeat(ACCOUNT.length)}/`;
// the scriptSig's length covers the height push, the tag, extranonce1 (8 bytes) and extranonce2 (4)
const coinbase1A = (tag: string) => COINBASE1.slice(0, -10) + (4 + tag.length + 8 + 4).toString(16) + '03a08601' + hexOf(tag);
const COINBASE1_A = coinbase1A(TAG);
const COINBASE1_A_SERVED = coinbase1A(TAG_SERVED);

function template(pool: keyof typeof RAW, extra: Record<string, unknown> = {}) {
  return {
    id: `${pool}-1`, height: 100001, pool_name: pool, coinbase1: pool === 'PoolA' ? COINBASE1_A : COINBASE1, coinbase2: COINBASE2,
    merkle_branches: [], version: '20000000', prev_hash: '00'.repeat(32), timestamp: tsHex(NOW_MS - 1000),
    nbits: '17034219', ntime: '66000000', clean_jobs: true, extranonce1: RAW[pool], extranonce2_length: 4,
    lat_ms: null, lat_m: null, ...extra,
  };
}

function expectMasked(text: string, served: { pool_name: string; extranonce1: string }[]) {
  for (const raw of Object.values(RAW)) expect(text).not.toContain(raw);
  // the account name is nowhere, as text or as bytes, and its place holds the same number of "*"
  expect(text).not.toContain(ACCOUNT);
  expect(text).not.toContain(hexOf(ACCOUNT));
  expect(text.includes(hexOf(TAG_SERVED)) || text.includes(TAG_SERVED)).toBe(true);
  expect(served.length).toBeGreaterThan(0);
  for (const t of served) {
    const raw = RAW[t.pool_name as keyof typeof RAW];
    expect(t.extranonce1).toBe(mask(t.pool_name, raw));
    expect(t.extranonce1).toHaveLength(raw.length);
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('EXTRANONCE1_MASK_KEY', KEY);
  vi.stubEnv('COINBASE_REDACT', `PoolA=${ACCOUNT}`);
  vi.stubEnv('POOL_BLACKLIST', '');
  resetConnectionMaskForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('../db/blocks');
  vi.doUnmock('../db/mining-notify');
  vi.doUnmock('../rabbitmq');
  vi.doUnmock('../db/unknown-parents');
  vi.doUnmock('../db/template-providers');
  vi.doUnmock('../db/pg');
  vi.doUnmock('../forksSummary');
  vi.doUnmock('../forksShare');
  delete (globalThis as { __heightDigest?: unknown }).__heightDigest;
  resetConnectionMaskForTests();
});

const templates = () => [template('PoolA'), template('PoolB')];

describe('served templates carry masked extranonce1', () => {
  it('/api/mining-notify', async () => {
    vi.doMock('../db/mining-notify', () => ({ getMiningNotifyByHeight: vi.fn(async () => templates()) }));
    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true, getHighestBlock: vi.fn(async () => ({ height: 100000 })) }));
    const { GET } = await import('../../app/api/mining-notify/route');
    const text = await (await GET(new NextRequest('http://test/api/mining-notify?height=100001'))).text();
    expectMasked(text, JSON.parse(text));
  });

  it('/api/realtime-prefill', async () => {
    vi.doMock('../db/blocks', () => ({
      enableHistoricalData: true,
      getHighestBlock: vi.fn(async () => ({ height: 100000, timestamp: Math.floor((NOW_MS - 60_000) / 1000) })),
    }));
    vi.doMock('../db/mining-notify', () => ({ fetchMiningNotifyAtHeights: vi.fn(async () => templates()) }));
    const { GET } = await import('../../app/api/realtime-prefill/route');
    const text = await (await GET()).text();
    expectMasked(text, JSON.parse(text).templates);
  });

  it('/api/analysis-data (including coinbaseRaw and the ASCII text)', async () => {
    vi.doMock('../db/blocks', () => ({ getBlockByHeight: vi.fn(async () => null), getInterestingBlocks: vi.fn(async () => []), getHighestBlock: vi.fn(async () => ({ height: 100000 })) }));
    vi.doMock('../db/mining-notify', () => ({ getAllMiningNotifyAtHeight: vi.fn(async () => templates()) }));
    vi.doMock('../db/unknown-parents', () => ({ getDrillBlocks: vi.fn(async () => []) }));
    const { GET } = await import('../../app/api/analysis-data/route');
    const text = await (await GET(new NextRequest('http://test/api/analysis-data?height=100001'))).text();
    const served = JSON.parse(text).results[0].mining_notifications;
    expectMasked(text, served);
    // The coinbase is rebuilt from the pseudonym: same length as the real one.
    const a = served.find((t: { pool_name: string }) => t.pool_name === 'PoolA');
    expect(a.coinbaseRaw).toBe(COINBASE1_A_SERVED + a.extranonce1 + '00'.repeat(4) + COINBASE2);
  });

  it('/api/forks drill-in (Postgres rows: bytea extranonce1, decoded coinbase fields)', async () => {
    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true }));
    const parent = '00'.repeat(32);
    const pgRow = (pool: keyof typeof RAW, job: string) => ({
      source_id: 1, source_name: pool, received_us: String(NOW_MS * 1000), height: 6_976_415, job_id: job,
      prev_hash: Buffer.alloc(32), coinbase1: Buffer.from(pool === 'PoolA' ? COINBASE1_A : COINBASE1, 'hex'), coinbase2: Buffer.from(COINBASE2, 'hex'),
      merkle_branches: Buffer.alloc(0), version: 536870912, nbits: 386000000, ntime: 1_711_276_032, clean_jobs: true,
      extranonce1: Buffer.from(RAW[pool], 'hex'), extranonce2_length: 4, copies: 1, conns: [1], parent_label: 'this',
    });
    vi.doMock('../db/unknown-parents', async importOriginal => ({
      ...(await importOriginal<object>()),
      getEpisodePoolRows: vi.fn(async () => Object.keys(RAW).map(pool => ({ parent, pool, n: '1', first_ms: String(NOW_MS),
        last_ms: String(NOW_MS), auxpow: '0', conns: [1], heights: { 6976415: 1 }, nbits: { 386000000: 1 } }))),
      getStaleEpisodePoolRows: vi.fn(async () => []),
      getInvalidCoinbaseFlags: vi.fn(async () => []),
      getEpisodeFacts: vi.fn(async () => [{ i: 1, tip: 900000, tip_last: 900000, bits_prev: null, bits_at: null, in_stale: false,
        stale_height: null, stale_header_source: null, stale_miner: null }]),
      getBestTipHeight: vi.fn(async () => null),
      getDrillRows: vi.fn(async () => ({ truncated: false, blocks: [],
        templates: (Object.keys(RAW) as (keyof typeof RAW)[]).map(pool => pgRow(pool, 'JOBSENTINEL')) })),
    }));
    vi.doMock('../db/template-providers', () => ({ getEpochGroupInputs: vi.fn(async () => ({ nodes: [], pairs: [], counted: [] })) }));
    const { GET } = await import('../../app/api/forks/route');
    const text = await (await GET(new Request(`http://test/api/forks?parent=${parent}`))).text();
    expectMasked(text, JSON.parse(text).templates);
    expect(text).not.toContain('JOBSENTINEL');   // job ids are per connection too: not in the template ids
  });

  it('/api/stream (direct and throttle-held templates)', async () => {
    let onMessage: ((msg: { content: Buffer } | null) => void) | undefined;
    const channel = {
      assertQueue: vi.fn(async () => ({ queue: 'q' })),
      bindQueue: vi.fn(async () => {}),
      consume: vi.fn(async (_q: string, cb: typeof onMessage) => { onMessage = cb; return { consumerTag: 't' }; }),
      ack: vi.fn(), cancel: vi.fn(async () => {}), deleteQueue: vi.fn(async () => {}), close: vi.fn(async () => {}),
    };
    vi.doMock('../rabbitmq', () => ({
      RABBITMQ_EXCHANGES: ['x'],
      createRabbitmqChannel: vi.fn(async () => ({ channel, connection: { close: vi.fn(async () => {}) } })),
    }));
    // A burst of 1 so the second PoolA template is held by the throttle and flushed by its timer.
    vi.stubEnv('STREAM_POOL_BURST', '1');
    vi.stubEnv('STREAM_POOL_RATE', '5');
    const { GET } = await import('../../app/api/stream/route');
    const abort = new AbortController();
    const response = await GET(new NextRequest('http://test/api/stream', { signal: abort.signal }));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value); // connection message; the consumer is set up by now
    expect(onMessage).toBeDefined();

    for (const t of [template('PoolA', { job_id: 'JOBSENTINEL1', ntime: '66000001' }), template('PoolA', { job_id: 'JOBSENTINEL2', ntime: '66000002' }), template('PoolB')]) {
      onMessage!({ content: Buffer.from(JSON.stringify(t)) });
    }
    onMessage!({ content: Buffer.from(`{"broken": "${RAW.PoolA}", "extranonce1":`) }); // unparseable: dropped
    while ((text.match(/"pool_name"/g) ?? []).length < 3) text += decoder.decode((await reader.read()).value);
    abort.abort();

    const served = text.split('\n\n').filter(l => l.startsWith('data: '))
      .map(l => JSON.parse(l.slice(6))).filter(m => m.extranonce1 !== undefined);
    expect(served.map(m => m.ntime)).toEqual(expect.arrayContaining(['66000001', '66000002']));
    expect(text).not.toContain('JOBSENTINEL');   // job ids are per connection too: never streamed
    expectMasked(text, served);
  });
});

/**
 * The height digest (/api/height-digest, /llms/height/<h>) is derived from templates but serves none: its statements
 * count in the database. Here the database answers every statement with rows that also carry what must never be
 * served (as if a statement had selected it), and a stored finding with a job id: neither output has any of it, and
 * no statement of the digest's own names those columns.
 */
describe('the height digest serves counts, never a template', () => {
  const s = scenario();
  const LEAK = { extranonce1: Buffer.from(RAW.PoolA, 'hex'), extranonce: RAW.PoolB, job_id: 'JOBSENTINEL', sample_job_id: 'JOBSENTINEL',
    coinbase1: Buffer.from(COINBASE1_A, 'hex'), coinbase2: Buffer.from(COINBASE2, 'hex'), coinbase_text: TAG };
  const flags = [{ key: 'invalid_coinbase_no_merkle', details: { offenders: [{ pool_name: 'Alpha', sample_job_id: 'JOBSENTINEL', extranonce1: RAW.PoolA }] } }];
  const statements: string[] = [];
  const answer = (sql: string, values: unknown[]): object[] => {
    statements.push(sql);
    const [from, to] = values as number[];
    if (sql.includes('AS final')) return Array.from({ length: to - from + 1 }, (_, i) => ({ height: from + i, final: from + i < H, t_from: '-infinity', t_to: 'infinity' }));
    if (sql.includes('FROM height_window')) return [{ t_from: '-infinity', t_to: 'infinity' }];
    if (sql.includes('extranonce1_len')) {
      return [
        { feed: 'PoolA', source_id: 1, version: 0x20000000, coinbase1: COINBASE1_A, coinbase2: COINBASE2, extranonce1_len: 8, extranonce2_length: 4, ntime: 1_797_354_100 },
        { feed: 'PoolA', source_id: 1, version: 0x20000010, coinbase1: coinbase1A(`/OtherPool/${ACCOUNT}/`), coinbase2: COINBASE2, extranonce1_len: 8, extranonce2_length: 4, ntime: 1_797_354_120 },
      ];
    }
    if (sql.includes('WITH per_source')) return s.rows.filter(r => r.height >= from && r.height <= to);
    if (sql.includes('has_findings')) return s.blocks.filter(b => b.height >= from && b.height <= to).map(b => (b.height === H ? { ...b, has_findings: true, flags } : b));
    if (sql.includes('FROM stale_blocks')) return [];
    if (sql.includes('coinbase_known')) return [{ block_hash: hashOf(H), pool: 'Pool One', seen_ms: String(seenAt(H)), branches: 12, coinbase_known: true }];
    if (sql.includes('block_template_matches')) return [{ block_hash: hashOf(H), pool: 'Alpha', conn: 1, source_id: 1, first_us: String(seenAt(H) * 1000 - 5_000_000),
      n_rows: '1', branches: 12, match_depth: 12, full_match: true, coinbase_prefix: true, coinbase_suffix: true, coinbase_layout: true }];
    throw new Error(`unexpected statement: ${sql.slice(0, 80)}`);
  };

  it('/api/height-digest and /llms/height/<h>', async () => {
    statements.length = 0;
    delete (globalThis as { __heightDigest?: unknown }).__heightDigest;
    vi.doMock('../db/pg', () => ({
      getPgPool: () => ({
        query: async (sql: string, values: unknown[] = []) => ({
          rows: answer(sql, values).map(r => (sql.includes('extranonce1_len') ? { ...LEAK, ...r } : { ...r, ...LEAK })),
        }),
      }),
    }));
    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true, getHighestBlock: vi.fn(async () => ({ height: H })) }));
    vi.doMock('../forksSummary', () => ({ getSummary: vi.fn(async () => ({ enabled: true, supported: true, tip_height: H, episodes: [] })) }));
    vi.doMock('../forksShare', () => ({ siteOrigin: async () => new URL('https://example.org') }));
    const api = await import('../../app/api/height-digest/route');
    const page = await import('../../app/llms/height/[height]/route');
    const json = await (await api.GET(new Request(`http://test/api/height-digest?height=${H}`))).text();
    const text = await (await page.GET(new Request(`http://test/llms/height/${H}`), { params: Promise.resolve({ height: String(H) }) })).text();
    expect(JSON.parse(json)).toMatchObject({ height: H, block: { findings: [{ key: 'invalid_coinbase_no_merkle', pools: [{ pool: 'Alpha', templates: 1 }] }], match: { state: 'verified' } } });
    expect(JSON.parse(json).feeds.length).toBeGreaterThan(0);
    expect(JSON.parse(json).departures).toContainEqual(
      { kind: 'mid_height_change', feed: 'PoolA', what: 'tag', values: [TAG_SERVED, `/OtherPool/${'*'.repeat(ACCOUNT.length)}/`], distinct: 2, connections: 1 },
    );
    expect(text).toContain('| Alpha | 21/20 ');
    for (const out of [json, text]) {
      for (const raw of [...Object.values(RAW), ACCOUNT, hexOf(ACCOUNT), 'JOBSENTINEL', COINBASE2, COINBASE1_A, TAG]) expect(out).not.toContain(raw);
      expect(out).not.toMatch(/extranonce|job_?id|coinbase1|coinbase2/i);
    }
    // The digest's statements never read raw extranonce1 bytes or job_id; only getMidHeightRows reads coinbase1/2 and
    // length(extranonce1) server-side (and redacts COINBASE_REDACT before extracting tags, verified above).
    const own = statements.filter(q => !q.includes('coinbase_known'));
    expect(own.length).toBeGreaterThanOrEqual(6);
    for (const q of own) {
      expect(q, q.slice(0, 60)).not.toMatch(/job_id|coinbase_tx|coinbase_script_sig/);
      if (q.includes('extranonce1_len')) {
        // Must only read length(t.extranonce1), never raw extranonce1 bytes.
        expect(q.replace(/length\(t\.extranonce1\)/g, '')).not.toMatch(/extranonce1(?!_len)/);
      } else {
        expect(q, q.slice(0, 60)).not.toMatch(/extranonce|coinbase1|coinbase2/);
      }
    }
  });
});

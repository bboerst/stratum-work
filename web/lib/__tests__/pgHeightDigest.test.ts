/**
 * The height digest's reads (lib/db/height-digest.ts) against a real, migrated database, as a user in the stratum_web
 * role: the statement that counts templates returns exactly what heightDigestSynthetic.ts counts for the same
 * synthetic templates (the unit tests build the digest from that counting), only rows inside each height's receive
 * window are counted, and /api/height-digest and /llms/height/<h> answer from them.
 *
 * Seed (made-up names): feed A on two connections, B and C on one, at heights K - 2 … K; the block at K carries a
 * transaction set A and B received; one of B's templates builds on a recorded stale block; one of A's templates at K
 * arrived hours before K's window. Holds TIP_LOCK (like the other suites that store blocks) while its blocks exist.
 * Skipped unless a test database is configured:
 *
 *   PG_TEST_HOST=… PG_TEST_USER=web PG_TEST_PASSWORD=… PG_TEST_ADMIN_DSN=postgresql://… npm test
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import type { TemplateCountSql } from '../db/height-digest';
import { countTemplates, type SyntheticTemplate } from './heightDigestSynthetic';
import { isPgTestEnabled } from './pgTestHelper';

const env = process.env;
const enabled = isPgTestEnabled();
const TIP_LOCK = 72_010_261;                // the same key in pgForks, pgBlocksBest, pgTemplateProviders, pgExclusionInvariant

describe.skipIf(!enabled)('Postgres height digest reads', () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  const K = 2_000_000 + run * 10;            // away from the other suites' heights
  const [A, B, C] = ['dgA', 'dgB', 'dgC'].map(n => `${n}-${run}`);
  const SITE = `zz-dg-${run}`;
  const NOW = Math.floor(Date.now() / 1000) * 1000;
  // one block every ten minutes; K's arrived three hours ago, so every window here has closed
  const seen = (h: number) => NOW - 3 * 3_600_000 + (h - K) * 600_000;
  const hash = (h: number, tag = 'b0') => `00${tag}${h.toString(16).padStart(8, '0')}`.padEnd(64, 'd');
  const STALE = hash(K - 1, 'e0');
  const branches = (set: string) => (set === '' ? '' : Number(set.slice(1)).toString(16).padStart(2, '0').repeat(32));
  const t = (height: number, feed: string, conn: number, ms: number, set: string, ntime: number, parent = hash(height - 1)): SyntheticTemplate =>
    ({ height, feed, conn, at: seen(height - 1) + ms, parent, set, ntime });
  const counted: SyntheticTemplate[] = [
    t(K - 2, A, 1, 1000, 'S6', 90),
    t(K - 1, A, 1, 1000, 'S5', 95), t(K - 1, B, 1, 2000, 'S5', 95),
    t(K, A, 2, 500, '', 99),                                     // an empty template, on connection b only
    t(K, A, 1, 1000, 'S1', 100), t(K, A, 2, 1040, 'S1', 100),    // one template on both connections
    t(K, A, 1, 31_000, 'S1', 130),                               // the same set sent again
    t(K, A, 2, 40_000, 'S2', 140),                               // a set only connection b received
    t(K, B, 1, 800, 'S1', 100), t(K, B, 1, 20_000, 'S3', 120),
    t(K, B, 1, 25_000, 'S4', 125, STALE),                        // on a recorded stale block
    t(K, C, 1, 900, '', 100), t(K, C, 1, 4000, '', 104),         // never a transaction set; no template at K - 1
  ];
  // a stuck feed's old job at K's height, 2 h 10 min before the block at K - 1: outside K's window (2 h before it),
  // inside the range's (2 h before the block at K - 3, twenty minutes earlier)
  const late: SyntheticTemplate = t(K, A, 1, -(2 * 3_600_000 + 600_000), 'S9', 1);
  const blockSets = new Map<number, string | null>([[K - 2, null], [K - 1, ''], [K, 'S1']]);

  let admin: Client;
  let db: typeof import('../db/height-digest');
  const sid = new Map<string, number>();

  async function cleanup() {
    await admin.query(`DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site = $1)`, [SITE]);
    await admin.query(`DELETE FROM sources WHERE site = $1`, [SITE]);
    await admin.query(`DELETE FROM stale_blocks WHERE block_hash = decode($1, 'hex')`, [STALE]);
    await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [K - 3, K]);
  }

  beforeAll(async () => {
    vi.resetModules();
    delete (globalThis as { __heightDigest?: unknown }).__heightDigest;
    Object.assign(process.env, {
      PG_HOST: env.PG_TEST_HOST, PG_PORT: env.PG_TEST_PORT ?? '5432', PG_DATABASE: env.PG_TEST_DATABASE ?? 'stratum',
      PG_USER: env.PG_TEST_USER, PG_PASSWORD: env.PG_TEST_PASSWORD, PG_SSLMODE: 'disable',
      POOL_BLACKLIST: '', ENABLE_HISTORICAL_DATA: 'true', SITE_URL: 'http://site.test',
    });
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query('SELECT pg_advisory_lock($1)', [TIP_LOCK]);   // released when admin disconnects (afterAll)
    await cleanup();
    for (const [feed, replica] of [[A, 'a'], [A, 'b'], [B, 'a'], [C, 'a']]) {
      const r = await admin.query(`INSERT INTO sources (name, site, replica) VALUES ($1, $2, $3) RETURNING id`, [feed, SITE, replica]);
      sid.set(`${feed}/${replica}`, r.rows[0].id);
    }
    const block = (h: number, o: { merkle?: string | null; tx?: number; pool?: object; analysis?: object } = {}) => admin.query(
      `INSERT INTO blocks (block_hash, height, block_time, seen_at, seen_via, coinbase_script_sig, mining_pool, analysis, tx_count, size, weight, merkle_branches)
       VALUES (decode($1, 'hex'), $2, 'epoch'::timestamptz + $3::bigint * interval '1 millisecond',
               'epoch'::timestamptz + $3::bigint * interval '1 millisecond', 'zmq', '\\x00', $4::jsonb, $5::jsonb, $6, 1400000, 3990000, decode($7, 'hex'))`,
      [hash(h), h, seen(h), JSON.stringify(o.pool ?? {}), JSON.stringify(o.analysis ?? {}), o.tx ?? 2000, o.merkle ?? null]);
    await block(K - 3);
    await block(K - 2);                                          // its merkle path isn't stored
    await block(K - 1, { merkle: '', tx: 1 });                   // an empty block
    await block(K, { merkle: branches('S1'), tx: 2500, pool: { id: 1, name: 'Pool Dg', identification_method: 'tag' },
      analysis: { flags: [{ key: 'invalid_coinbase_no_merkle', icon: 'error', details: { offenders: [{ pool_name: C, sample_job_id: 'JOBSENTINEL' }] } }] } });
    await admin.query(
      `INSERT INTO stale_blocks (block_hash, height, prev_hash, version, block_time, bits, nonce, merkle_root,
                                 chaintip_status, last_status, tip_hash, fork_height, first_seen, mining_pool)
       VALUES (decode($1, 'hex'), $2, decode($3, 'hex'), 1, now() - interval '4 hours', 486604799, 1, '\\x00', 'valid-fork',
               'valid-fork', decode($1, 'hex'), $2 - 1, now() - interval '4 hours', $4::jsonb)`,
      [STALE, K - 1, hash(K - 2), JSON.stringify({ id: 2, name: 'Stale Dg' })]);
    let job = 0;
    for (const x of [...counted, late]) {
      await admin.query(
        `INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2, merkle_branches,
                                version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length)
         VALUES ('epoch'::timestamptz + $1::bigint * interval '1 millisecond', $2, $3, $4,
                 stratum_prev_hash_to_block_hash(decode($5, 'hex')), '\\x01', '\\x02', decode($6, 'hex'), 536870912, 486604799, $7, true,
                 '\\xc0ffee01', 4)`,
        [x.at, sid.get(`${x.feed}/${x.conn === 1 ? 'a' : 'b'}`), x.height, `dg${++job}`, x.parent, branches(x.set), x.ntime]);
    }
    db = await import('../db/height-digest');
  }, 120_000);                                   // may wait for another suite's tip lock

  afterAll(async () => {
    if (admin) {
      await cleanup();
      await admin.end();
    }
    const { getPgPool } = await import('../db/pg');
    await getPgPool().end();
    delete process.env.SITE_URL;
  });

  const sorted = (rows: TemplateCountSql[]) => {
    const k = (r: TemplateCountSql) => [String(r.height).padStart(9, '0'), r.kind, r.feed, r.other ?? '', r.parent ?? ''].join('\u0001');
    return rows.map(r => ({ ...r })).sort((x, y) => (k(x) < k(y) ? -1 : k(x) > k(y) ? 1 : 0));
  };

  it('every window here has closed, and the range\'s bounds come with each row', async () => {
    const w = await db.getHeightWindows(K - 2, K);
    expect(w.map(x => [x.height, x.final])).toEqual([[K - 2, true], [K - 1, true], [K, true]]);
    expect(new Set(w.map(x => `${x.t_from} ${x.t_to}`)).size).toBe(1);
    // from 2 h before the block at K - 3 to 2 h after the block at K (compared in the database: no text parsing here)
    const { rows: [bounds] } = await admin.query(
      `SELECT $1::timestamptz = 'epoch'::timestamptz + $3::bigint * interval '1 millisecond' AS from_ok,
              $2::timestamptz = 'epoch'::timestamptz + $4::bigint * interval '1 millisecond' AS to_ok`,
      [w[0].t_from, w[0].t_to, seen(K - 3) - 2 * 3_600_000, seen(K) + 2 * 3_600_000]);
    expect(bounds).toEqual({ from_ok: true, to_ok: true });
  });

  it('counts the templates exactly as the unit tests\' counting does, leaving out a row outside its height\'s window', async () => {
    const [w] = await db.getHeightWindows(K - 2, K);
    const rows = await db.getTemplateCounts(K - 2, K, w.t_from, w.t_to);
    expect(sorted(rows)).toEqual(sorted(countTemplates(counted, blockSets)));
    // spelled out for the height asked for: A's copy on b counts once, its re-send twice; the late row is not there
    expect(rows.find(r => r.kind === 'feed' && r.height === K && r.feed === A)).toMatchObject({ templates: 4, sets: 2, empty_templates: 1, conns: 2 });
    expect(rows.filter(r => r.kind === 'pair' && r.height === K)).toMatchObject([{ feed: A, other: B, sets: 1 }]);
    expect(rows.filter(r => r.kind === 'match').map(r => [r.height, r.feed, r.conns, r.templates])).toEqual([[K, A, 2, 3], [K, B, 1, 1]]);
    // ... though the late row is at that height and inside the range's bounds: its own height's window leaves it out
    const { rows: [inside] } = await admin.query(
      `SELECT count(*)::int AS n FROM templates t JOIN sources s ON s.id = t.source_id
        WHERE s.site = $1 AND t.height = $2 AND t.received_at >= $3 AND t.received_at <= $4`, [SITE, K, w.t_from, w.t_to]);
    expect(inside.n).toBe(counted.filter(x => x.height === K).length + 1);
  });

  it('reads the blocks, the stale blocks and the block\'s exact matches', async () => {
    const blocks = await db.getDigestBlocks(K - 2, K, K);
    expect(blocks.map(b => [b.height, b.branches, b.has_findings, b.flags === null])).toEqual([[K - 2, null, false, true], [K - 1, 0, false, true], [K, 1, true, false]]);
    expect(blocks[2]).toMatchObject({ hash: hash(K), pool: 'Pool Dg', identified_by: 'tag', template_creator: null, seen_ms: String(seen(K)),
      seen_via: 'zmq', tx_count: 2500, size: 1_400_000, weight: 3_990_000 });
    expect(blocks[0].pool).toBeNull();
    expect(await db.getStaleBlocksAt(K - 2, K - 1)).toEqual([{ height: K - 1, hash: STALE, pool: 'Stale Dg' }]);
    const matches = await db.getDigestMatchRows(K);
    expect(matches.map(m => [m.pool, m.conn, m.full_match, m.n_rows, m.first_us])).toEqual([
      [B, 1, true, '1', String((seen(K - 1) + 800) * 1000)], [A, 1, true, '2', String((seen(K - 1) + 1000) * 1000)],
      [A, 2, true, '1', String((seen(K - 1) + 1040) * 1000)]]);
    expect(matches.every(m => m.block_hash === hash(K))).toBe(true);
    expect(await db.getDigestMatchRows(K - 1)).toEqual([]);       // an empty block matches nothing
  });

  it('/api/height-digest and /llms/height/<h> answer from them', async () => {
    const api = await import('../../app/api/height-digest/route');
    const res = await api.GET(new Request(`http://localhost/api/height-digest?height=${K}`));
    const text = await res.text();
    expect(res.status, text.slice(0, 300)).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(text).not.toContain('JOBSENTINEL');
    const d = JSON.parse(text);
    expect(d).toMatchObject({ height: K, state: 'mined', final: true, duration_ms: 600_000, previous_block_seen_ms: seen(K - 1) });
    expect(d.feeds).toMatchObject([
      { feed: A, connections: 2, templates: 4, sets: 2, empty_templates: 1, empty_ms: 500, first_ms: 0, reliable: true, parents: 1,
        templates_per_min: 0.4, base: { heights: 2, templates_per_min: 0.1 } },
      { feed: B, connections: 1, templates: 3, sets: 3, empty_templates: 0, empty_ms: 0, first_ms: 300, reliable: true, parents: 2 },
      { feed: C, connections: 1, templates: 2, sets: 0, empty_templates: 2, empty_ms: null, first_ms: 400, reliable: false },
    ]);
    expect(d.parents).toEqual([
      { hash: hash(K - 1), kind: 'active', pool: null, feeds: 3, templates: 8, names: [] },
      { hash: STALE, kind: 'stale', pool: 'Stale Dg', feeds: 1, templates: 1, names: [B] },
    ]);
    expect(d.pairs).toEqual([{ feeds: [A, B], shared: 1, of: 2, prev: [1, 1] }]);
    expect(d.block).toMatchObject({
      hash: hash(K), pool: 'Pool Dg', identified_by: 'tag', seen_ms: seen(K), seen_via: 'zmq', transactions: 2500,
      findings: [{ key: 'invalid_coinbase_no_merkle', pools: [{ pool: C, templates: 1 }] }],
      match: { state: 'verified', closest: null, feeds: [
        { feed: B, connections: ['a'], lead_ms: 600_000 - 800, templates: 1, coinbase: null },
        { feed: A, connections: ['a', 'b'], lead_ms: 600_000 - 1000, templates: 3, coinbase: null }] },
    });
    expect(d.baseline).toMatchObject({ from_height: K - 20, to_height: K - 1, heights: 2, blocks: 3, match: { empty_block: 1, unknown: 2, verified: 0, no_match: 0 } });
    expect(d.departures.map((x: { kind: string }) => x.kind).sort()).toEqual(['finding', 'fork']);

    const page = await import('../../app/llms/height/[height]/route');
    const md = await page.GET(new Request(`http://localhost/llms/height/${K}`), { params: Promise.resolve({ height: String(K) }) });
    expect(md.status).toBe(200);
    expect(md.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    const body = await md.text();
    expect(body).toContain(`| ${A} | 4/2 (0.2; 0.1) | 0.5s (none) | +0s (+0s) |`);
    expect(body).toContain(`http://site.test/height/${K}`);
    expect(body).not.toContain('JOBSENTINEL');
  }, 60_000);
});

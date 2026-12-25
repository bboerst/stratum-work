/**
 * Kind 'vpn' sources (sources.kind = 'vpn'; timing_source(), db/migrations/20261213000001_vpn_sources.sql) against a
 * real, migrated database, as a user in the stratum_web role: their templates count for contents (copies, matching,
 * every-connection views, counts), never for timing (first seen, who had it first, lead, fork lanes, durations).
 *
 * Seed (made-up names): pool P on two timeable connections (sites 'aa' and 'ab') and one kind 'vpn' connection whose
 * site sorts first ('a-vpn': by (site, replica) alone it would be connection a). The kind 'vpn' connection gets an
 * EARLIER exact copy of the primary's template, a job of its own, and a template while both timeable connections are
 * silent. Pool Q has exactly P's timeable rows and no kind 'vpn' source: every de-duplicated read of P equals Q's.
 * Pool V has only a kind 'vpn' connection. The block at H carries the set of P's first template. Templates on an
 * unknown parent U and on a recorded stale block S at H - 1 cover the parent summaries and stale_tip_templates(); an
 * unknown parent U2 only kind 'vpn' connections saw makes an episode without a time.
 * Holds TIP_LOCK (like the other suites that store blocks) while its blocks exist. Skipped unless a test database is
 * configured:
 *
 *   PG_TEST_HOST=… PG_TEST_USER=web PG_TEST_PASSWORD=… PG_TEST_ADMIN_DSN=postgresql://… npm test
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { isPgTestEnabled } from './pgTestHelper';

const env = process.env;
const enabled = isPgTestEnabled();
const TIP_LOCK = 72_010_261;                // the same key in pgForks, pgBlocksBest, pgHeightDigest, ...

describe.skipIf(!enabled)('Postgres reads with kind vpn sources', () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  const H = 1_100_000 + run * 4;             // away from the other suites' heights
  const [P, Q, V] = ['vpnP', 'vpnQ', 'vpnV'].map(n => `${n}-${run}`);
  const SITES = [`aa-${run}`, `ab-${run}`, `a-vpn-${run}`];
  const [SA, SB, SV] = SITES;
  const T0 = Math.floor(Date.now() / 1000) - 2 * 86_400;   // the block at H - 1; inside the live unknown-parents read
  const r6 = run.toString(16).padStart(6, '0');
  const blk = (k: string) => '0000' + r6 + k.repeat(26) + '00';
  const [B2, B1, B0, BN, S, U, U2] = [blk('a2'), blk('a1'), blk('a0'), blk('af'), blk('5e'), blk('e7'), blk('e8')];
  const X = 'aa', Y = 'bb', Z = 'cc', W = 'dd', X2 = 'ee';   // transaction sets (one byte repeated over a branch)
  let admin: Client;
  const sid: Record<string, number> = {};

  const insert = (src: string, s: number, height: number, job: string, set: string, ntime: number, parent = B1, lat: number | null = null) =>
    admin.query(
      `INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2, merkle_branches,
                              version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length, latency_ms, latency_method)
       VALUES (to_timestamp($1::float8), $2, $3, $4, stratum_prev_hash_to_block_hash(decode($5, 'hex')), '\\x01', '\\x02',
               decode(repeat($6, 32), 'hex'), 536870912, 386000000, $7, true, '\\xc0ffee01', 4, $8,
               CASE WHEN $8::real IS NULL THEN NULL ELSE 'tcp' END::latency_method)`,
      [T0 + s, sid[src], height, job, parent, set, ntime, lat]);
  const block = (hash: string, height: number, at: number, merkle: string | null = null) => admin.query(
    `INSERT INTO blocks (block_hash, height, block_time, seen_at, seen_via, coinbase_script_sig, merkle_branches)
     VALUES (decode($1, 'hex'), $2, to_timestamp($3::float8), to_timestamp($3::float8), 'zmq', '\\x00', decode($4, 'hex'))`,
    [hash, height, T0 + at, merkle === null ? null : merkle.repeat(32)]);

  async function cleanup() {
    await admin.query(`DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site = ANY ($1::text[]))`, [SITES]);
    await admin.query(`DELETE FROM sources WHERE site = ANY ($1::text[])`, [SITES]);
    await admin.query(`DELETE FROM unknown_parent_pools WHERE pool = ANY ($1::text[])`, [[P, Q, V]]);
    await admin.query(`DELETE FROM stale_parent_pools WHERE pool = ANY ($1::text[])`, [[P, Q, V]]);
    await admin.query(`DELETE FROM stale_blocks WHERE block_hash = decode($1, 'hex')`, [S]);
    await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [H - 2, H + 1]);
  }

  beforeAll(async () => {
    vi.resetModules();
    Object.assign(process.env, {
      PG_HOST: env.PG_TEST_HOST, PG_PORT: env.PG_TEST_PORT ?? '5432', PG_DATABASE: env.PG_TEST_DATABASE ?? 'stratum',
      PG_USER: env.PG_TEST_USER, PG_PASSWORD: env.PG_TEST_PASSWORD, PG_SSLMODE: 'disable', POOL_BLACKLIST: '',
      ENABLE_HISTORICAL_DATA: 'true',
    });
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query('SELECT pg_advisory_lock($1)', [TIP_LOCK]);   // released when admin disconnects (afterAll)
    await cleanup();
    for (const [key, pool, site, kind] of [
      ['P/aa', P, SA, null], ['P/ab', P, SB, null], ['P/vpn', P, SV, 'vpn'],
      ['Q/aa', Q, SA, null], ['Q/ab', Q, SB, null], ['V/vpn', V, SV, 'vpn'],
    ] as const) {
      const r = await admin.query(`INSERT INTO sources (name, site, kind) VALUES ($1, $2, $3) RETURNING id`, [pool, site, kind]);
      sid[key] = r.rows[0].id;
    }
    await block(B2, H - 2, -600);
    await block(B1, H - 1, 0);
    await block(B0, H, 600, X);                                   // the block at H: P's first template's set
    await block(BN, H + 1, 1200);
    await admin.query(
      `INSERT INTO stale_blocks (block_hash, height, prev_hash, version, block_time, bits, nonce, merkle_root,
                                 chaintip_status, last_status, tip_hash, fork_height, first_seen)
       VALUES (decode($1, 'hex'), $2, decode($3, 'hex'), 1, to_timestamp($4::float8), 386000000, 1, '\\x00', 'valid-fork',
               'valid-fork', decode($1, 'hex'), $2 - 1, to_timestamp($4::float8))`, [S, H - 1, B2, T0 + 1]);
    // P and Q get the same timeable rows; only P has the kind 'vpn' connection
    for (const p of ['P', 'Q']) {
      await insert(`${p}/aa`, 0.020, H, `${p}x`, X, 100, B1, 20);           // the primary's
      await insert(`${p}/ab`, 0.030, H, `${p}xb`, X, 100, B1, 30);          // its exact copy on ab
      await insert(`${p}/aa`, 30.0, H, `${p}x2`, X2, 130, B1, 5);
      await insert(`${p}/ab`, 200.0, H, `${p}w`, W, 300, B1, 7);            // both silent before it: a gap fill
      await insert(`${p}/aa`, 400.0, H + 1, `${p}n`, X, 400, B0);           // the next height's work
      await insert(`${p}/aa`, 10.0, H, `${p}u`, '11', 110, U);              // on an unknown parent
      await insert(`${p}/aa`, 12.0, H, `${p}s`, '12', 112, S);              // on the stale block
    }
    await insert('P/vpn', 0.005, H, 'vx', X, 100, B1, 1);                    // an EARLIER exact copy of the primary's
    await insert('P/vpn', 5.0, H, 'vy', Y, 105);                             // a job of its own
    await insert('P/vpn', 150.0, H, 'vz', Z, 250);                           // while aa and ab are silent
    await insert('P/vpn', 399.0, H + 1, 'vn', X, 400, B0);                   // the next height, before aa
    await insert('P/vpn', 8.0, H, 'vu', '11', 110, U);                       // copy of P's U template, earlier
    await insert('P/vpn', 50.0, H, 'vu2', '13', 150, U);                     // its own U job, later
    await insert('P/vpn', 9.0, H, 'vs', '12', 112, S);                       // copy of P's S template, earlier
    await insert('V/vpn', 0.001, H, 'Vx', X, 100);                           // V: only a kind 'vpn' connection
    await insert('V/vpn', 20.0, H, 'Vu', '11', 110, U);
    await insert('V/vpn', 21.0, H, 'Vs', '12', 112, S);
    await insert('V/vpn', 30.0, H, 'Vv', '14', 130, U2);                     // a parent only kind 'vpn' sources saw
    await insert('P/vpn', 31.0, H, 'vv', '15', 131, U2);
  }, 120_000);                                   // may wait for another suite's tip lock

  afterAll(async () => {
    if (admin) {
      await cleanup();
      await admin.end();
    }
    const { getPgPool } = await import('../db/pg');
    await getPgPool().end();
  });

  const us = (s: number) => String(BigInt(Math.round((T0 + s) * 1e6)));
  const window = async () => (await admin.query(
    `SELECT t_from::text AS f, t_to::text AS t FROM height_window($1, $1)`, [H])).rows[0] as { f: string; t: string };

  it('templates_copies: kind vpn rows are class vpn, ranked last, never primary; their contents still compared', async () => {
    const w = await window();
    const { rows } = await admin.query(
      `SELECT c.site, c.job_id, c.class, c.source_rank, c.is_primary, c.primary_match, c.copies::int AS copies
         FROM templates_copies($1, $1, $2, $3) c WHERE c.pool = $4 ORDER BY c.received_at`, [H, w.f, w.t, P]);
    const by = Object.fromEntries(rows.map(r => [r.job_id, r]));
    expect(rows.filter(r => r.site === SV).map(r => [r.job_id, r.class, r.source_rank, r.is_primary, r.primary_match]))
      .toEqual([
        ['vx', 'vpn', 3, false, 'copy'],          // an exact copy of the primary's: contents say so
        ['vy', 'vpn', 3, false, 'other_job'],
        ['vu', 'vpn', 3, false, 'copy'],          // copies of the primary's templates on U and S
        ['vs', 'vpn', 3, false, 'copy'],
        ['vv', 'vpn', 3, false, 'other_job'],
        ['vu2', 'vpn', 3, false, 'other_job'],
        ['vz', 'vpn', 3, false, 'other_job'],
      ]);
    expect([by.Px.class, by.Px.source_rank, by.Px.copies, by.Pxb.class, by.Pxb.source_rank, by.Pw.class])
      .toEqual(['primary', 1, 2, 'copy', 2, 'gap_fill']);
    // a height where a pool has only kind 'vpn' rows: no primary
    const { rows: v } = await admin.query(
      `SELECT DISTINCT c.class, c.is_primary FROM templates_copies($1, $1, $2, $3) c WHERE c.pool = $4`, [H, w.f, w.t, V]);
    expect(v).toEqual([{ class: 'vpn', is_primary: false }]);
  });

  it('templates_dedup: no kind vpn row, no vpn time; P reads exactly like Q, which has no vpn source', async () => {
    const w = await window();
    const read = async (pool: string) => (await admin.query(
      `SELECT d.job_id, d.class, d.site, d.first_seen::text, d.received_at::text, d.copies::int AS copies, d.replicas,
              d.sites, d.site_first_seen, d.first_seen_latency_ms, d.latency_ms
         FROM templates_dedup($1, $1, $2, $3) d WHERE d.pool = $4 ORDER BY d.first_seen, d.job_id`, [H, w.f, w.t, pool])).rows
      .map(r => ({ ...r, job_id: r.job_id.slice(1) }));
    const p = await read(P);
    expect(p).toEqual(await read(Q));
    expect(p.map(r => [r.job_id, r.class, r.copies, r.first_seen_latency_ms])).toEqual([
      ['x', 'primary', 2, 20],                    // first seen from aa (20 ms estimate), not the earlier vpn copy
      ['u', 'primary', 1, null], ['s', 'primary', 1, null], ['x2', 'primary', 1, 5], ['w', 'gap_fill', 1, 7],
    ]);
    expect(p.every(r => r.site !== SV && !r.sites.includes(SV) && !(SV in r.site_first_seen))).toBe(true);
    const { rows: v } = await admin.query(
      `SELECT count(*)::int AS n FROM templates_dedup($1, $1, $2, $3) d WHERE d.pool = $4`, [H, w.f, w.t, V]);
    expect(v[0].n).toBe(0);
  });

  it('R1 / R4: templatesAtHeight and firstSeenByPool never show a vpn time; a vpn-only pool has no first seen', async () => {
    const pg = await import('../db/postgres');
    const hexNs = (s: number) => (BigInt(us(s)) * BigInt(1000)).toString(16);
    const r1 = (await pg.templatesAtHeight(H)).filter(t => t.pool_name === P);
    expect(r1.map(t => [t.timestamp, t.site])).toEqual([
      [hexNs(0.020), SA], [hexNs(10), SA], [hexNs(12), SA], [hexNs(30), SA], [hexNs(200), SB]]);
    const first = await pg.firstSeenByPool(H);
    const mine = first.filter(f => [P, Q, V].includes(f.poolName));
    expect(mine.map(f => [f.poolName, f.firstSeenTimestamp, f.firstSeenLatencyMs])).toEqual([[P, hexNs(0.020), 20], [Q, hexNs(0.020), 20]]);
  });

  it('R1c: every connection, vpn ones listed last; a vpn copy never sets the time when a timeable copy exists', async () => {
    const pg = await import('../db/postgres');
    const hexNs = (s: number) => (BigInt(us(s)) * BigInt(1000)).toString(16);
    const got = (await pg.templatesAtHeightAllConnections(H)).filter(t => t.pool_name === P);
    const row = (ntime: string) => got.find(t => t.ntime === ntime);
    expect([row('00000064')?.timestamp, row('00000064')?.conns]).toEqual([hexNs(0.020), ['a', 'b', 'c']]);
    expect([row('00000069')?.timestamp, row('00000069')?.conns]).toEqual([hexNs(5), ['c']]);   // vpn's own job: listed
    expect(row('000000fa')?.conns).toEqual(['c']);                                              // and while aa/ab silent
  });

  it('fork lanes: lanes, first work and lane ends from timeable connections only', async () => {
    const db = await import('../db/fork-lanes');
    const w = await window();
    const lanes = (await db.getLaneTemplates(H, w.f, w.t, [], [])).filter(l => l.pool === P);
    expect(lanes[0].at_us).toBe(us(0.020));
    expect(lanes.some(l => l.at_us === us(150))).toBe(false);
    const first = await db.getFirstWork(H, [B1], (T0 - 60) * 1000, (T0 + 900) * 1000, [Q, V]);
    expect(first).toEqual([{ hash: B1, at_us: us(0.020) }]);
    const ends = await db.getLaneEnds(H, [P], [us(200)], (T0 + 900) * 1000);
    expect(ends).toEqual([{ pool: P, end_us: us(400) }]);       // not the vpn connection's 399 s
  });

  it('height digest counts: every connection counts, first times are timeable only (null for a vpn-only feed)', async () => {
    const db = await import('../db/height-digest');
    const w = await window();
    const rows = await db.getTemplateCounts(H, H, w.f, w.t);
    const feed = (f: string) => rows.find(r => r.kind === 'feed' && r.feed === f);
    const match = (f: string) => rows.find(r => r.kind === 'match' && r.feed === f);
    // P: x (one, over its copies), y, z, u, u2, s, v, x2, w; Q: x, u, s, x2, w
    expect([feed(P)?.templates, feed(P)?.conns, feed(P)?.first_us]).toEqual([9, 3, us(0.020)]);
    expect([feed(Q)?.templates, feed(Q)?.first_us, feed(Q)?.first_set_us]).toEqual([5, us(0.020), us(0.020)]);
    expect([feed(V)?.templates, feed(V)?.conns, feed(V)?.first_us, feed(V)?.first_set_us]).toEqual([4, 1, null, null]);
    expect([match(P)?.templates, match(P)?.conns, match(P)?.first_us]).toEqual([3, 3, us(0.020)]);   // per connection
    expect([match(V)?.templates, match(V)?.first_us]).toEqual([1, null]);
    expect(rows.find(r => r.kind === 'parent' && r.feed === P && r.parent === U)?.first_us).toBe(us(10));
  });

  it('block template matches: a vpn match is listed with timing false and is never "first"', async () => {
    const db = await import('../db/block-template-matches');
    const { blockMatches, matchesByPool } = await import('../blockTemplateMatches');
    const rows = (await db.getMatchRows(H)).filter(r => [P, V].includes(r.pool) && r.full_match);
    expect(rows.map(r => [r.pool, r.conn, r.timing, r.first_us])).toEqual([
      [P, 1, true, us(0.020)], [P, 2, true, us(0.030)], [V, 1, false, us(0.001)], [P, 3, false, us(0.005)]]);
    const [b] = blockMatches(await db.getMatchBlocks(H), rows, []);
    const byPool = matchesByPool(b.matches, false);
    expect(byPool.map(m => [m.pool, m.first.connection, m.t_ms])).toEqual([[P, 'a', (T0 + 0.020) * 1000], [V, 'a', null]]);
    const digest = await db.getMatchRows(H);   // getDigestMatchRows reads the same with the same flag
    const dg = await (await import('../db/height-digest')).getDigestMatchRows(H);
    expect(dg.filter(r => r.pool === P).map(r => r.timing)).toEqual(digest.filter(r => r.pool === P).map(r => r.timing));
  });

  it('stale_tip_templates: templates counted from every source, times from timeable ones (none for vpn-only)', async () => {
    const { rows } = await admin.query(
      `SELECT pool, templates::int AS n, first_template_at::text AS f, last_template_at::text AS l,
              mined_after_switch IS NULL AS no_switch
         FROM stale_tip_templates($1, $1) WHERE pool = ANY ($2::text[]) AND tip = 'stale' ORDER BY pool`, [H, [P, V]]);
    const ts = async (s: number) => (await admin.query(`SELECT to_timestamp($1::float8)::text AS t`, [T0 + s])).rows[0].t;
    expect(rows).toEqual([
      { pool: P, n: 1, f: await ts(12), l: await ts(12), no_switch: false },   // the vpn copy is the same template
      { pool: V, n: 1, f: null, l: null, no_switch: true },
    ]);
  });

  it('parent summaries: refresh functions and the live read agree; times timeable, a vpn-only pool keeps its own', async () => {
    const ms = (s: number) => String(Math.round((T0 + s) * 1000));
    const [from, to] = [new Date((T0 - 3600) * 1000), new Date((T0 + 3600) * 1000)];
    const uPrev = (await admin.query(`SELECT stratum_prev_hash_to_block_hash(decode($1, 'hex')) AS p`, [U])).rows[0].p;
    await admin.query('SELECT unknown_parent_pools_refresh($1, $2::int[], $3, $4)', [uPrev, [H], from, to]);
    await admin.query('SELECT stale_parent_pools_refresh(decode($1, \'hex\'), $2, $3, $4)', [S, H, from, to]);
    const stored = async (table: string, parent: string) => (await admin.query(
      `SELECT pool, n, (extract(epoch FROM first_received) * 1000)::bigint::text AS first_ms,
              (extract(epoch FROM last_received) * 1000)::bigint::text AS last_ms,
              (extract(epoch FROM extent_from) * 1000)::bigint::text AS from_ms,
              (extract(epoch FROM extent_to) * 1000)::bigint::text AS to_ms, conns
         FROM ${table} WHERE prev_hash = stratum_prev_hash_to_block_hash(decode($1, 'hex')) AND pool = ANY ($2::text[])
        ORDER BY pool`, [parent, [P, V]])).rows;
    expect(await stored('unknown_parent_pools', U)).toEqual([
      // not the vpn copy's 8 s nor its own job's 50 s; the extent (read bounds) covers both
      { pool: P, n: 2, first_ms: ms(10), last_ms: ms(10), from_ms: ms(8), to_ms: ms(50), conns: [1, 3] },
      { pool: V, n: 1, first_ms: null, last_ms: null, from_ms: ms(20), to_ms: ms(20), conns: [1] },   // vpn only: no time
    ]);
    expect(await stored('stale_parent_pools', S)).toEqual([
      { pool: P, n: 1, first_ms: ms(12), last_ms: ms(12), from_ms: ms(9), to_ms: ms(12), conns: [1, 3] },
      { pool: V, n: 1, first_ms: null, last_ms: null, from_ms: ms(21), to_ms: ms(21), conns: [1] },
    ]);
    const up = await import('../db/unknown-parents');
    const str = (v: string | null) => (v === null ? null : String(v));
    const live = (await up.getLiveEpisodePoolRows([])).filter(r => r.parent === U && [P, V].includes(r.pool))
      .map(r => ({ pool: r.pool, n: Number(r.n), first_ms: str(r.first_ms), last_ms: str(r.last_ms), from_ms: str(r.from_ms),
        to_ms: str(r.to_ms), conns: r.conns }));
    expect(live).toEqual(await stored('unknown_parent_pools', U));
  });

  it('an episode only kind vpn connections saw: listed with its pools, no first / last / duration, in /api/forks too', async () => {
    const [from, to] = [new Date((T0 - 3600) * 1000), new Date((T0 + 3600) * 1000)];
    const u2 = (await admin.query(`SELECT stratum_prev_hash_to_block_hash(decode($1, 'hex')) AS p`, [U2])).rows[0].p;
    await admin.query('SELECT unknown_parent_pools_refresh($1, $2::int[], $3, $4)', [u2, [H], from, to]);
    const { getEpisodes } = await import('../unknownParents');
    const e = (await getEpisodes({ pools: [], tip: H + 1 }, 'all', { providers: false })).find(x => x.parent === U2);
    expect(e && [e.first_ms, e.last_ms, e.duration_ms, e.facts.tip_at_first, e.pools.map(p => p.pool).sort(), e.templates])
      .toEqual([null, null, null, null, [P, V].sort(), 2]);
    expect([e!.from_ms, e!.to_ms]).toEqual([(T0 + 30) * 1000, (T0 + 31) * 1000]);
    const { GET } = await import('../../app/api/forks/route');
    const res = await GET(new Request('http://site.test/api/forks?range=all&providers=0') as never);
    const body = await res.json() as { episodes?: { parent: string; first_ms: number | null; duration_ms: number | null }[] };
    const api = body.episodes?.find(x => x.parent === U2);
    expect(api && [api.first_ms, api.duration_ms]).toEqual([null, null]);
  });
});

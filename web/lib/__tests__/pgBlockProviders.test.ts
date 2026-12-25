/**
 * /api/block-providers (app/api/block-providers/route.ts; lib/db/block-providers.ts, lib/blockProviders.ts,
 * lib/coinbasePayer.ts) against a real, migrated database, as a user in the stratum_web role (#524).
 *
 * Seeds an epoch with:
 *   - Pool A (identified by payout address) and Pool B (identified by coinbase tag)
 *   - FeedA paying Pool A (Provider A), FeedB paying Pool B (Provider B)
 *   - MultiFeed with two nodes: (MultiFeed, Pool A) with more sets in Provider A (so feedOf[MultiFeed] = Provider A)
 *     and (MultiFeed, Pool B) in Provider B (simulating a multi-node feed / mid-epoch provider switch)
 * Checks end-to-end:
 *   - Block matched by (MultiFeed, Pool B) alone credits ONLY Provider B (not Provider A)
 *   - Block matched by (FeedB, Pool B) + (MultiFeed, Pool B) credits ONLY Provider B (not bogus "several")
 *   - Block matched by (FeedA, Pool A) + (MultiFeed, Pool A) credits ONLY Provider A
 *   - Empty block returns state 'empty'; unmatched block of a collected pool returns 'not_matched';
 *     no coinbase or extranonce bytes leak into the HTTP response.
 *
 * Holds TIP_LOCK (like pgTemplateProviders and pgExclusionInvariant) while its blocks exist. Skipped unless a test
 * database is configured:
 *
 *   PG_TEST_HOST=… PG_TEST_USER=web PG_TEST_PASSWORD=… PG_TEST_ADMIN_DSN=postgresql://… npm test
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { addressFromScript } from '../../utils/addressFromScript';
import { isPgTestEnabled } from './pgTestHelper';

const env = process.env;
const enabled = isPgTestEnabled();
const TIP_LOCK = 72_010_261;

function u64le(v: bigint): string {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b.toString('hex');
}

function buildCoinbase(tag: string, scriptHex: string) {
  const tagHex = Buffer.from(tag, 'utf8').toString('hex');
  const en1 = 'c0ffee01';
  const heightPush = '0340420f';
  const sigLen = (heightPush.length + tagHex.length + en1.length) / 2 + 4;
  const cb1 = '0100000001' + '00'.repeat(32) + 'ffffffff' + sigLen.toString(16).padStart(2, '0') + heightPush + tagHex;
  const cb2 = 'ffffffff01' + u64le(BigInt(312_500_000)) + (scriptHex.length / 2).toString(16).padStart(2, '0') + scriptHex + '00000000';
  return { cb1, en1, en2len: 4, cb2 };
}

describe.skipIf(!enabled)('Postgres block providers (node-level attribution)', () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  const E = 5_000 + (run % 50);                // between pgTemplateProviders (4,900+) and pgExclusionInvariant (5,500+)
  const base = E * 2016 + 16;                  // aligned to CREDIT_BUCKET = 16
  const H_B_SOLO = base + 1;
  const H_B_JOINT = base + 2;
  const H_A_JOINT = base + 3;
  const H_EMPTY = base + 4;
  const H_UNMATCHED = base + 5;
  const tag = `wbp${run}`;
  const SITE = `zz-bp-${run}`;
  const [fA, fB, fM] = [`${tag}-FeedA`, `${tag}-FeedB`, `${tag}-Multi`];
  const ID = 960_000 + (run % 1000) * 10;
  const [PA, PB] = [ID + 1, ID + 2];
  const NAME_A = `${tag} Pool A`;
  const NAME_B = `${tag} Pool B`;
  const SCRIPT_A = '0014' + 'aa'.repeat(20);
  const SCRIPT_UNLISTED = '6a04deadbeef';
  const ADDR_A = addressFromScript(Buffer.from(SCRIPT_A, 'hex'))!;
  const T0 = 1_790_000_000;
  const BITS = 0x207fffff;
  const hash = (k: string) => '00' + run.toString(16).padStart(6, '0') + k.repeat(24) + 'ffffffff';
  const BR_B_SOLO = '11'.repeat(32);
  const BR_B_JOINT = '22'.repeat(32);
  const BR_A_JOINT = '33'.repeat(32);
  const BR_UNMATCHED = '44'.repeat(32);

  let admin: Client;
  const sid: Record<string, number> = {};
  let job = 0;

  async function cleanup() {
    for (const t of ['template_set_pairs', 'template_set_feeds', 'template_set_heights']) {
      await admin.query(`DELETE FROM ${t} WHERE height BETWEEN $1 AND $2`, [E * 2016, E * 2016 + 2015]);
    }
    await admin.query(`DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site = $1)`, [SITE]);
    await admin.query(`DELETE FROM sources WHERE site = $1`, [SITE]);
    await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [base - 2, base + 20]);
    await admin.query(`DELETE FROM pools WHERE id IN ($1, $2)`, [PA, PB]);
  }

  const block = (h: number, hHex: string, at: number, poolId: number, poolName: string, branches: string) => admin.query(
    `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, pool_id, mining_pool, bits, merkle_branches)
     VALUES (decode($1, 'hex'), $2, to_timestamp($3), to_timestamp($3), '\\x00', $4, $5::jsonb, $6, decode($7, 'hex'))`,
    [hHex, h, at, poolId, JSON.stringify({ id: poolId, name: poolName }), BITS, branches]);

  const tpl = (feed: string, height: number, at: number, parent: string, branch: string, cb: { cb1: string; en1: string; en2len: number; cb2: string }) => admin.query(
    `INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2, merkle_branches,
                            version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length)
     VALUES (to_timestamp($1::float8), $2, $3, $4, stratum_prev_hash_to_block_hash(decode($5, 'hex')), decode($6, 'hex'),
             decode($7, 'hex'), decode($8, 'hex'), 536870912, $9, $10, true, decode($11, 'hex'), $12)`,
    [at, sid[feed], height, `j${++job}`, parent, cb.cb1, cb.cb2, branch, BITS, T0 + job, cb.en1, cb.en2len]);

  beforeAll(async () => {
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query('SELECT pg_advisory_lock($1)', [TIP_LOCK]);
    await cleanup();

    await admin.query(`INSERT INTO pools (id, name, tags, addresses, definition) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [PA, NAME_A, [], [ADDR_A], JSON.stringify({ id: PA, name: NAME_A, addresses: [ADDR_A] })]);
    await admin.query(`INSERT INTO pools (id, name, tags, addresses, definition) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [PB, NAME_B, [`/${NAME_B}/`], [], JSON.stringify({ id: PB, name: NAME_B, tags: [`/${NAME_B}/`] })]);

    for (const feed of [fA, fB, fM]) {
      sid[feed] = (await admin.query(`INSERT INTO sources (name, site, replica) VALUES ($1, $2, 'a') RETURNING id`, [feed, SITE])).rows[0].id;
    }

    // Seed blocks in bucket [base, base + 15]
    const hPrev = hash('a0');
    await block(base, hPrev, T0, PA, NAME_A, 'aa'.repeat(32));
    await block(H_B_SOLO, hash('b1'), T0 + 600, PB, NAME_B, BR_B_SOLO);
    await block(H_B_JOINT, hash('b2'), T0 + 1200, PB, NAME_B, BR_B_JOINT);
    await block(H_A_JOINT, hash('a3'), T0 + 1800, PA, NAME_A, BR_A_JOINT);
    await block(H_EMPTY, hash('e4'), T0 + 2400, PA, NAME_A, '');
    await block(H_UNMATCHED, hash('f5'), T0 + 3000, PB, NAME_B, BR_UNMATCHED);

    // Seed template_set_* for epoch E:
    //   Provider A: (fA, PA) 100 sets + (fM, PA) 60 sets (shared 55 -> 91.7%)  => feedOf[fM] = Provider A
    //   Provider B: (fB, PB) 100 sets + (fM, PB) 40 sets (shared 38 -> 95.0%)  => secondary node of fM sits in Provider B
    await admin.query(`INSERT INTO template_set_heights (height, templates) VALUES ($1, 300)`, [base]);
    for (const [feed, pid, sets] of [[fA, PA, 100], [fM, PA, 60], [fB, PB, 100], [fM, PB, 40]] as const) {
      await admin.query(
        `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
         VALUES ($1, $2, $3, $4, $4, to_timestamp($5), to_timestamp($5))`, [base, feed, pid, sets, T0]);
    }
    await admin.query(
      `INSERT INTO template_set_pairs (height, feed_a, pool_a, feed_b, pool_b, shared) VALUES ($1, $2, $3, $4, $5, $6)`,
      [base, fA, PA, fM, PA, 55]);
    await admin.query(
      `INSERT INTO template_set_pairs (height, feed_a, pool_a, feed_b, pool_b, shared) VALUES ($1, $2, $3, $4, $5, $6)`,
      [base, fB, PB, fM, PB, 38]);

    const cbPaysA = buildCoinbase('/AnyTag/', SCRIPT_A);             // identified as Pool A by address
    const cbPaysB = buildCoinbase(`/${NAME_B}/`, SCRIPT_UNLISTED);  // identified as Pool B by scriptSig tag

    // H_B_SOLO: matched only by MultiFeed paying Pool B -> must credit ONLY Provider B
    await tpl(fM, H_B_SOLO, T0 + 500, hPrev, BR_B_SOLO, cbPaysB);
    // H_B_JOINT: matched by FeedB (Pool B) and MultiFeed (Pool B) -> must credit ONLY Provider B (no bogus "several")
    await tpl(fB, H_B_JOINT, T0 + 1100, hash('b1'), BR_B_JOINT, cbPaysB);
    await tpl(fM, H_B_JOINT, T0 + 1105, hash('b1'), BR_B_JOINT, cbPaysB);
    // H_A_JOINT: matched by FeedA (Pool A) and MultiFeed (Pool A) -> must credit ONLY Provider A
    await tpl(fA, H_A_JOINT, T0 + 1700, hash('b2'), BR_A_JOINT, cbPaysA);
    await tpl(fM, H_A_JOINT, T0 + 1705, hash('b2'), BR_A_JOINT, cbPaysA);
    // H_EMPTY: empty template on fA -> block is still 'empty'
    await tpl(fA, H_EMPTY, T0 + 2300, hash('a3'), '', cbPaysA);
  });

  afterAll(async () => {
    if (!admin) return;
    await cleanup();
    await admin.end();
  });

  it('credits multi-node feed matches via each template\'s own (feed, pool paid) node', async () => {
    vi.resetModules();
    const g = globalThis as Record<string, unknown>;
    for (const k of ['__templateSetEpochs', '__providersEvidence', '__blockProviders']) delete g[k];
    Object.assign(process.env, {
      PG_HOST: env.PG_TEST_HOST, PG_PORT: env.PG_TEST_PORT ?? '5432', PG_DATABASE: env.PG_TEST_DATABASE ?? 'stratum',
      PG_USER: env.PG_TEST_USER, PG_PASSWORD: env.PG_TEST_PASSWORD, PG_SSLMODE: 'disable',
      POOL_BLACKLIST: '', ENABLE_HISTORICAL_DATA: 'true',
    });
    const m = await import('../../app/api/block-providers/route');
    const res = await m.GET(new Request(`http://localhost/api/block-providers?from=${base}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    const { getPgPool } = await import('../db/pg');
    await getPgPool().end();
    delete (global as unknown as { stratumPgPool?: unknown }).stratumPgPool;

    const byH = new Map<number, { state: string; feeds: string[]; providers: { name: string; feeds: string[] }[] }>(
      body.blocks.map((b: { height: number; state: string; feeds: string[]; providers: { name: string; feeds: string[] }[] }) => [b.height, b]),
    );

    expect(byH.get(H_B_SOLO)).toMatchObject({
      state: 'provider',
      feeds: [fM],
      providers: [{ name: NAME_B, feeds: [fB] }],
    });
    expect(byH.get(H_B_JOINT)).toMatchObject({
      state: 'provider',
      feeds: [fB, fM].sort(),
      providers: [{ name: NAME_B, feeds: [fB] }],
    });
    expect(byH.get(H_A_JOINT)).toMatchObject({
      state: 'provider',
      feeds: [fA, fM].sort(),
      providers: [{ name: NAME_A, feeds: [fA, fM].sort() }],
    });
    expect(byH.get(H_EMPTY)).toMatchObject({ state: 'empty', feeds: [], providers: [] });
    expect(byH.get(H_UNMATCHED)).toMatchObject({ state: 'not_matched', feeds: [], providers: [] });

    // Never leak coinbase or extranonce bytes into the API response
    const raw = JSON.stringify(body);
    expect(raw).not.toContain('c0ffee01');
    expect(raw).not.toContain(SCRIPT_A);
  });
});

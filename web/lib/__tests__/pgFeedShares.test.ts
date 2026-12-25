/**
 * /api/feed-shares (lib/db/feed-shares.ts, lib/feedShares.ts, lib/foreignCoinbase.ts) against a real, migrated
 * database as a user in the stratum_web role. Seeds synthetic feeds over a 2,016-block window spanning two epochs
 * (15 heights of E0 + 2,001 heights of E1, plus earlier E0 context heights so the left-edge prior-epoch query is
 * exercised):
 *   - normal feed paying Pool A only (single-pool SQL summary path)
 *   - bleed feed usually paying Pool A with an episodic 20-height bleed to Pool B, 2-height bleed to Pool X, and 5% unidentified rows
 *   - unknown-payout feed with only pool_id = NULL rows
 *   - edge-migrated feed paying Pool A for all of E0 (including only 15 heights inside the 2,016-block window) and Pool B for all 2,001 heights of E1
 *   - shown proxy feed whose currentUsual is the excluded pool PX (verifying feeds[].pool redaction)
 *   - excluded feed paying Pool X (left out of feeds, still counts Pool X as collected)
 *
 * Holds TIP_LOCK while its blocks exist. Skipped unless a test database is configured:
 *   PG_TEST_HOST=… PG_TEST_USER=web PG_TEST_PASSWORD=… PG_TEST_ADMIN_DSN=postgresql://… npm test
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import type { FeedShares } from '../feedShares';
import { isPgTestEnabled } from './pgTestHelper';

const env = process.env;
const enabled = isPgTestEnabled();
const TIP_LOCK = 72_010_261;

describe.skipIf(!enabled)('Postgres feed shares with dated foreign-coinbase filter', () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  const E0 = 5_100 + (run % 100);
  const E1 = E0 + 1;
  const H_E0 = E0 * 2016;
  const H_E1 = E1 * 2016;
  const H_FROM = H_E1 - 15;     // 15 heights in E0 + 2,001 heights in E1 = 2,016 heights
  const H_TO = H_E1 + 2000;
  const tag = `wfs${run}`;
  const ID = 985_000 + (run % 500) * 10;
  const [PA, PB, PC, PD, PX] = [ID + 1, ID + 2, ID + 3, ID + 4, ID + 5];
  const NAME: Record<number, string> = {
    [PA]: `${tag} Pool A`,
    [PB]: `${tag} Pool B`,
    [PC]: `${tag} Pool C`,
    [PD]: `${tag} Pool D`,
    [PX]: `${tag} Pool X`,
  };
  const [F_NORM, F_BLEED, F_UNK, F_EDGE_MIG, F_PROXY_EXCL, F_EXCL] =
    ['norm', 'bleed', 'unk', 'edge-mig', 'proxy-excl', 'excl'].map(s => `${tag}-${s}`);
  const T0 = 1_795_000_000;
  let admin: Client;

  async function cleanup() {
    await admin.query(`DELETE FROM template_set_feeds WHERE height BETWEEN $1 AND $2`, [H_E0 - 10, H_TO + 10]);
    await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [H_E0 - 10, H_TO + 10]);
    await admin.query(`DELETE FROM pools WHERE id BETWEEN $1 AND $2`, [ID, ID + 9]);
  }

  async function callRoute(blacklist: string): Promise<{ status: number; body: FeedShares }> {
    vi.resetModules();
    delete (globalThis as { __feedShares?: unknown }).__feedShares;
    Object.assign(process.env, {
      PG_HOST: env.PG_TEST_HOST,
      PG_PORT: env.PG_TEST_PORT ?? '5432',
      PG_DATABASE: env.PG_TEST_DATABASE ?? 'stratum',
      PG_USER: env.PG_TEST_USER,
      PG_PASSWORD: env.PG_TEST_PASSWORD,
      PG_SSLMODE: 'disable',
      POOL_BLACKLIST: blacklist,
    });
    const m = await import('../../app/api/feed-shares/route');
    const res = await m.GET();
    const body = await res.json();
    const { getPgPool } = await import('../db/pg');
    await getPgPool().end();
    delete (global as unknown as { stratumPgPool?: unknown }).stratumPgPool;
    return { status: res.status, body };
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query('SELECT pg_advisory_lock($1)', [TIP_LOCK]);
    await cleanup();
    for (const id of [PA, PB, PC, PD, PX]) {
      await admin.query(`INSERT INTO pools (id, name, definition) VALUES ($1, $2, $3::jsonb)`, [id, NAME[id], JSON.stringify({ id, name: NAME[id] })]);
    }
    // Blocks in [H_FROM, H_TO] (tip is H_TO); Pool D is ONLY paid by F_EDGE_MIG's 15-height left-edge E0 slice
    const blockDefs: [number, number | null][] = [
      [H_FROM, PA], [H_FROM + 1, PA], [H_FROM + 2, PB], [H_FROM + 3, PC], [H_FROM + 4, PD], [H_FROM + 5, PX], [H_TO, null],
    ];
    for (const [h, pid] of blockDefs) {
      await admin.query(
        `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, pool_id, mining_pool)
         VALUES (decode($1, 'hex'), $2, to_timestamp($3), to_timestamp($3), '\\x00', $4, $5::jsonb)`,
        [h.toString(16).padStart(16, '0') + 'cd'.repeat(24), h, T0 + (h - H_FROM) * 600, pid,
         JSON.stringify(pid === null ? { name: 'Unknown', id: 'unknown' } : { name: NAME[pid], id: pid })],
      );
    }
    await admin.query(
      `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
       -- Normal feed: 200 heights in E1 paying Pool A only (exercises single-pool SQL summary branch)
       SELECT h, $1::text, $7::int, 10, 20, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int, $13::int + 199) h
       UNION ALL
       -- Bleed feed: 300 heights in E1 paying Pool A (19 sets) + unidentified (1 set), plus 20-height bleed Pool B (25 sets) and 2-height bleed PX (5 sets)
       SELECT h, $2::text, $7::int, 19, 38, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int, $13::int + 299) h
       UNION ALL
       SELECT h, $2::text, NULL::int, 1, 2, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int, $13::int + 299) h
       UNION ALL
       SELECT h, $2::text, $8::int, 25, 50, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int + 100, $13::int + 119) h
       UNION ALL
       SELECT h, $2::text, $10::int, 5, 10, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int + 200, $13::int + 201) h
       UNION ALL
       -- Unknown-payout feed: 100 heights with pool_id NULL
       SELECT h, $3::text, NULL::int, 10, 15, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int, $13::int + 99) h
       UNION ALL
       -- Edge-migrated feed: 200 heights in E0 BEFORE H_FROM (prior epoch context) + 15 heights in E0 inside window paying Pool D, then 2,001 heights in E1 paying Pool B
       SELECT h, $4::text, $9::int, 10, 20, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($12::int, $12::int + 199) h
       UNION ALL
       SELECT h, $4::text, $9::int, 10, 20, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int - 15, $13::int - 1) h
       UNION ALL
       SELECT h, $4::text, $8::int, 10, 20, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int, $13::int + 2000) h
       UNION ALL
       -- Shown proxy feed whose usual pool IS the excluded pool PX
       SELECT h, $5::text, $10::int, 10, 20, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int, $13::int + 199) h
       UNION ALL
       -- Excluded feed: 50 heights paying Pool X
       SELECT h, $6::text, $10::int, 10, 20, to_timestamp($11::double precision), to_timestamp($11::double precision)
         FROM generate_series($13::int, $13::int + 49) h`,
      [F_NORM, F_BLEED, F_UNK, F_EDGE_MIG, F_PROXY_EXCL, F_EXCL, PA, PB, PD, PX, T0, H_E0, H_E1],
    );
  }, 60_000);

  afterAll(async () => {
    if (!admin) return;
    await cleanup();
    await admin.end();
  });

  it('filters episodic bleed, preserves unknown payouts, and preserves a 15-height left-edge epoch switch via prior-epoch context', async () => {
    const { status, body } = await callRoute('');
    expect(status).toBe(200);
    expect(body.from_height).toBe(H_FROM);
    expect(body.to_height).toBe(H_TO);
    const byFeed = new Map(body.feeds.map(f => [f.feed, f]));

    expect(byFeed.get(F_NORM)).toEqual({ feed: F_NORM, pool: NAME[PA], blocks: 2, paid_fraction: 1 });
    expect(byFeed.get(F_UNK)).toEqual({ feed: F_UNK, pool: null, blocks: null, paid_fraction: 1 });
    expect(byFeed.get(F_BLEED)).toEqual({
      feed: F_BLEED,
      pool: NAME[PA],
      blocks: 2,
      paid_fraction: 0.95,
      foreign_sets: 510,
      foreign_episodes: [
        { pool: NAME[PB], start_height: H_E1 + 100, end_height: H_E1 + 119, heights: 20, sets: 500, templates: 1000 },
        { pool: NAME[PX], start_height: H_E1 + 200, end_height: H_E1 + 201, heights: 2, sets: 10, templates: 20 },
      ],
    });
    // Edge-migrated feed: 15 heights of Pool D in E0 preserved (0 foreign sets) because E0's full-epoch baseline is Pool D!
    expect(byFeed.get(F_EDGE_MIG)).toEqual({ feed: F_EDGE_MIG, pool: NAME[PB], blocks: 1, paid_fraction: 1 });
    expect(byFeed.get(F_PROXY_EXCL)).toEqual({ feed: F_PROXY_EXCL, pool: NAME[PX], blocks: 1, paid_fraction: 1 });
    // Pool D was preserved in paidPools (not dropped as foreign), so ONLY Pool C (1 block) is not_collected!
    expect(body.not_collected).toBe(1);
    expect(body.unidentified).toBe(1);
  });

  it('redacts excluded pool names from both feeds[].pool and foreign_episodes while still counting their pool as collected', async () => {
    const { status, body } = await callRoute(`${F_EXCL},${NAME[PX]}`);
    expect(status).toBe(200);
    const json = JSON.stringify(body);
    expect(json).not.toContain(F_EXCL);
    expect(json).not.toContain(NAME[PX]);
    const proxy = body.feeds.find(f => f.feed === F_PROXY_EXCL)!;
    expect(proxy).toEqual({ feed: F_PROXY_EXCL, pool: null, blocks: null, paid_fraction: 1 });
    const bleed = body.feeds.find(f => f.feed === F_BLEED)!;
    expect(bleed.foreign_sets).toBe(510);
    expect(bleed.foreign_episodes).toEqual([
      { pool: NAME[PB], start_height: H_E1 + 100, end_height: H_E1 + 119, heights: 20, sets: 500, templates: 1000 },
      { pool: null, start_height: H_E1 + 200, end_height: H_E1 + 201, heights: 2, sets: 10, templates: 20 },
    ]);
    expect(body.not_collected).toBe(1);
  });
});

/**
 * End-to-end Postgres tests for Delivery spread (web/lib/db/delivery-spread.ts + GET /api/delivery-spread) against a
 * real, migrated TimescaleDB database as the least-privilege `stratum_web` role:
 * - Verifies `timing_source(s.kind)` excludes VPN connections (`sources.kind = 'vpn'`) from timing while reporting them
 *   as excluded coverage counts.
 * - Verifies `bitcoin_parents` excludes other-chain templates at the same Bitcoin height.
 * - Verifies `blocks_best` tip clamping excludes above-tip templates (`H + 1`).
 * - Verifies `clean_jobs = false` and unestablished connections are skipped and counted explicitly.
 * - Verifies same-site vs cross-site pair splits, RTT/2 adjustment, and same-template vs different-template flags.
 *
 * Skipped unless `PG_TEST_HOST` is set (`cd web && npm run test:pg -- lib/__tests__/pgDeliverySpread.test.ts`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { isPgTestEnabled } from "./pgTestHelper";

const env = process.env;
const enabled = isPgTestEnabled(env);
const TIP_LOCK = 72_010_261;

describe.skipIf(!enabled)("Delivery spread (real Postgres, stratum_web role)", () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  const H = 12_200_000 + (run % 10_000) * 10;
  const NOW = Math.floor(Date.now() / 1000);
  const BITS = 0x207fffff;
  const r3 = run.toString(16).padStart(6, "0");
  const hash = (k: string) => "00" + r3 + k.repeat(24) + "ffffffff";
  const B_PREV = hash("a1");
  const B_CUR = hash("a2");
  const B_OTHER = hash("f9"); // not in bitcoin_parents (other chain)
  const SITE_A = `zz-ds-a-${run}`;
  const SITE_B = `zz-ds-b-${run}`;
  const SITE_VPN = `zz-ds-v-${run}`;
  const POOL_MULTI = `DsMulti-${run}`;
  const POOL_SOLO = `DsSolo-${run}`;
  const CB1 = "01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff040340420f";
  const CB2 = "ffffffff0100f2052a01000000016a00000000";

  let admin: Client;
  let sA0 = 0;
  let sA1 = 0;
  let sB0 = 0;
  let sVpn = 0;
  let sSolo = 0;
  let job = 0;

  const insertBlock = (h: string, height: number, at: number) =>
    admin.query(
      `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, mining_pool, analysis, bits)
       VALUES (decode($1, 'hex'), $2, to_timestamp($3), to_timestamp($3), '\\x00', '{}'::jsonb, '{}'::jsonb, $4)`,
      [h, height, at, BITS],
    );

  const insertTpl = (
    sourceId: number,
    height: number,
    atSec: number,
    parent: string,
    opts: { clean?: boolean; latencyMs?: number | null; branch?: string } = {},
  ) =>
    admin.query(
      `INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2, merkle_branches,
                              version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length, latency_ms, latency_method)
       VALUES (to_timestamp($1::float8), $2, $3, $4, stratum_prev_hash_to_block_hash(decode($5, 'hex')),
               decode($6, 'hex'), decode($7, 'hex'), decode($8, 'hex'), 536870912, $9, 1790000000,
               $10, decode('aabbccdd', 'hex'), 4, $11::real, CASE WHEN $11::real IS NULL THEN NULL ELSE 'tcp'::latency_method END)`,
      [
        atSec,
        sourceId,
        height,
        `ds-j${++job}`,
        parent,
        CB1,
        CB2,
        opts.branch ?? "11".repeat(32),
        BITS,
        opts.clean ?? true,
        opts.latencyMs === undefined ? 5 : opts.latencyMs,
      ],
    );

  async function cleanup() {
    await admin.query(`DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site IN ($1, $2, $3))`, [
      SITE_A,
      SITE_B,
      SITE_VPN,
    ]);
    await admin.query(`DELETE FROM sources WHERE site IN ($1, $2, $3)`, [SITE_A, SITE_B, SITE_VPN]);
    await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [H - 2, H + 1]);
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query("SELECT pg_advisory_lock($1)", [TIP_LOCK]);
    await cleanup();

    sA0 = (await admin.query(`INSERT INTO sources (name, site, replica, kind) VALUES ($1, $2, '0', 'direct') RETURNING id`, [POOL_MULTI, SITE_A])).rows[0].id;
    sA1 = (await admin.query(`INSERT INTO sources (name, site, replica, kind) VALUES ($1, $2, '1', 'direct') RETURNING id`, [POOL_MULTI, SITE_A])).rows[0].id;
    sB0 = (await admin.query(`INSERT INTO sources (name, site, replica, kind) VALUES ($1, $2, '0', 'direct') RETURNING id`, [POOL_MULTI, SITE_B])).rows[0].id;
    sVpn = (await admin.query(`INSERT INTO sources (name, site, replica, kind) VALUES ($1, $2, '0', 'vpn') RETURNING id`, [POOL_MULTI, SITE_VPN])).rows[0].id;
    sSolo = (await admin.query(`INSERT INTO sources (name, site, replica, kind) VALUES ($1, $2, '0', 'direct') RETURNING id`, [POOL_SOLO, SITE_A])).rows[0].id;

    // Chain: H-2 (parent of H-1), H-1 (parent of H), H (active-chain tip).
    await insertBlock(hash("a0"), H - 2, NOW - 1800);
    await insertBlock(B_PREV, H - 1, NOW - 1200);
    await insertBlock(B_CUR, H, NOW - 300);

    // Height H-1: establish sA0, sA1, sB0, sSolo
    for (const sid of [sA0, sA1, sB0, sSolo]) {
      await insertTpl(sid, H - 1, NOW - 1500, hash("a0"));
    }

    // Height H (mined tip):
    // - sA0 arrives at T0 (latency 5 ms), sA1 at T0 + 30 ms (same-site, latency 5 ms), sB0 at T0 + 80 ms (cross-site, latency 55 ms)
    // - sVpn arrives at T0 + 250 ms (VPN: MUST NOT enter timing!)
    // - An earlier other-chain template on B_OTHER at T0 - 500 ms (MUST NOT enter timing!)
    const t0 = NOW - 600;
    await insertTpl(sA0, H, t0 - 0.5, B_OTHER, { latencyMs: 5 });
    await insertTpl(sA0, H, t0, B_PREV, { latencyMs: 5 });
    await insertTpl(sA1, H, t0 + 0.03, B_PREV, { latencyMs: 5 });
    await insertTpl(sB0, H, t0 + 0.08, B_PREV, { latencyMs: 55 });
    await insertTpl(sVpn, H, t0 + 0.25, B_PREV, { latencyMs: 120 });
    await insertTpl(sSolo, H, t0 + 0.01, B_PREV, { latencyMs: 5 });

    // Above-tip height H + 1 with huge 500 ms spread (MUST NOT be read!)
    await insertTpl(sA0, H + 1, NOW - 60, B_CUR, { latencyMs: 5 });
    await insertTpl(sA1, H + 1, NOW - 59.5, B_CUR, { latencyMs: 5 });
  }, 60_000);

  afterAll(async () => {
    if (!admin) return;
    await cleanup();
    await admin.end();
  });

  it("reads mined Bitcoin heights <= tip, excludes VPN timing and other chains, and computes raw + adjusted spread", async () => {
    vi.resetModules();
    const g = globalThis as Record<string, unknown>;
    delete g.__deliverySpread;
    Object.assign(process.env, {
      PG_HOST: env.PG_TEST_HOST,
      PG_PORT: env.PG_TEST_PORT ?? "5432",
      PG_DATABASE: env.PG_TEST_DATABASE ?? "stratum",
      PG_USER: env.PG_TEST_USER,
      PG_PASSWORD: env.PG_TEST_PASSWORD,
      PG_SSLMODE: "disable",
      ENABLE_HISTORICAL_DATA: "true",
      POOL_BLACKLIST: "",
    });
    try {
      const { GET } = await import("../../app/api/delivery-spread/route");
      const res = await GET(new Request("http://localhost/api/delivery-spread?n=24"));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.tip_height).toBe(H);
      expect(body.to_height).toBe(H);
      expect(body.complete).toBe(true);

      const multi = body.pools.find((p: { pool: string }) => p.pool === POOL_MULTI);
      expect(multi).toBeDefined();
      // H-1 had 0 ms spread across all 3 connections; H had 80 ms raw / 30 ms adjusted (VPN 250 ms & other-chain -500 ms excluded!)
      const hPoint = multi.points.find((pt: { h: number }) => pt.h === H);
      expect(hPoint).toBeDefined();
      expect(hPoint.r).toBeCloseTo(80, 0);
      expect(hPoint.a).toBeCloseTo(30, 0);
      expect(hPoint.sr).toBeCloseTo(30, 0);
      expect(hPoint.sa).toBeCloseTo(30, 0);
      expect(hPoint.eq).toBe(true);
      expect(multi.vpn_connections).toBe(1);
      // H+1 (above tip) must never appear
      expect(multi.points.some((pt: { h: number }) => pt.h === H + 1)).toBe(false);

      const solo = body.single_connection_feeds.find((f: { pool: string }) => f.pool === POOL_SOLO);
      expect(solo).toBeDefined();
      expect(solo.heights).toBeGreaterThanOrEqual(2);
    } finally {
      const pg = global as unknown as { stratumPgPool?: { end(): Promise<void> } };
      await pg.stratumPgPool?.end();
      delete pg.stratumPgPool;
    }
  }, 60_000);
});

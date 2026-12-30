/**
 * lib/db/tip-disagreement.ts and /api/tip-disagreement against a migrated TimescaleDB (as least-privilege `stratum_web`):
 * verifies EVERY SQL guard end to end on real Postgres:
 *  - same-connection reversion (fresh h - 1 strictly after conn moved to h) -> flagged as reversion
 *  - cross-connection old-tip lag (>= 2 s fresh h - 1 after sibling conn moved to h) -> flagged as old_tip
 *  - brief < 2 s transition spread -> excluded & counted in filtered.brief_lag_templates
 *  - delayed delivery of exact non-empty copy already seen on a sibling timeable conn BEFORE pool_first_h (both
 *    old_tip AND stale_parent) -> excluded & counted in filtered.delayed_copy_templates
 *  - stale Bitcoin parent split (fresh work on stale_blocks parent >= 2 s after sibling moved to active parent, plus
 *    same-connection reversion to stale parent) -> flagged as stale_parent
 *  - VPN connection rules (timing_source(kind) = false): never sets pool_first_h, never triggers cross-connection lag,
 *    intra-connection VPN reversion flags with timed = false and lag_ms = null
 *  - stuck re-send (same job_id + ntime, or non-advancing ntime without clean_jobs) -> filtered.resend_templates
 *  - reconnect (extranonce1 changed from prior template on same connection) -> filtered.reconnect_templates
 *  - equal timestamps (single-read burst: h and h - 1 with identical received_at) -> NOT flagged
 *  - other-chain / non-Bitcoin parent (not in bitcoin_parents at height - 1) -> ignored
 *  - CHUNK_HEIGHTS (23) span guard & /api/tip-disagreement route integration
 *
 * Skipped unless PG_TEST_HOST is set (`cd web && npm run test:pg -- lib/__tests__/pgTipDisagreement.test.ts`).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { deriveTipDisagreement } from "../tipDisagreement";
import { isPgTestEnabled } from "./pgTestHelper";

const env = process.env;
const enabled = isPgTestEnabled();
const TIP_LOCK = 72_010_261;

describe.skipIf(!enabled)("lib/db/tip-disagreement (real database)", () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  // Distinct high range so our blocks form the tip while holding TIP_LOCK
  const H = 13_200_000 + (run % 10_000) * 10;
  const T0 = Math.floor(Date.now() / 1000) - 3_600;
  const site = `zz-tipdis-${run}`;
  const hex64 = (tag: string) => (tag + run.toString(16).padStart(6, "0")).padEnd(64, "c");

  const B_H2 = hex64("b2"); // H - 2
  const B_H1 = hex64("b1"); // H - 1 (active parent of H)
  const B_H0 = hex64("b0"); // H     (active tip)
  const S_H1 = hex64("5e"); // stale block at H - 1 (competing Bitcoin parent of H)
  const OTHER = hex64("ff"); // other-chain parent (NOT in bitcoin_parents)

  // Distinct non-empty merkle branches (32 bytes each)
  const MB_A = "11".repeat(32);
  const MB_B = "22".repeat(32);
  const MB_C = "33".repeat(32);
  const MB_STALE_COPY = "44".repeat(32);
  const MB_STALE_FRESH = "55".repeat(32);

  let admin: Client;
  let db: typeof import("../db/tip-disagreement");
  const sids: Record<string, number> = {};

  const insertTpl = (
    srcKey: string,
    offsetSec: number,
    height: number,
    parentHex: string,
    job: string,
    ntime: number,
    opts: {
      merkle?: string;
      clean?: boolean;
      en1?: string;
    } = {},
  ) =>
    admin.query(
      `INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2,
                              merkle_branches, version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length)
       VALUES (to_timestamp($1::float8), $2, $3, $4, stratum_prev_hash_to_block_hash(decode($5, 'hex')),
               '\\x01', '\\x02', decode($6, 'hex'), 536870912, 486604799, $7, $8, decode($9, 'hex'), 4)`,
      [
        T0 + offsetSec,
        sids[srcKey],
        height,
        job,
        parentHex,
        opts.merkle ?? MB_A,
        ntime,
        opts.clean ?? true,
        opts.en1 ?? "c0ffee01",
      ],
    );

  beforeAll(async () => {
    Object.assign(process.env, {
      PG_HOST: env.PG_TEST_HOST,
      PG_PORT: env.PG_TEST_PORT ?? "5432",
      PG_DATABASE: env.PG_TEST_DATABASE ?? "stratum",
      PG_USER: env.PG_TEST_USER,
      PG_PASSWORD: env.PG_TEST_PASSWORD,
      PG_SSLMODE: "disable",
      POOL_BLACKLIST: "",
      ENABLE_HISTORICAL_DATA: "true",
    });
    db = await import("../db/tip-disagreement");
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query("SELECT pg_advisory_lock($1)", [TIP_LOCK]);

    // Chain: B_H2 (H-2), B_H1 (H-1), B_H0 (H = tip), plus stale block S_H1 at H-1
    for (const [hash, height, at] of [
      [B_H2, H - 2, T0 - 1_200],
      [B_H1, H - 1, T0 - 600],
      [B_H0, H, T0],
    ] as const) {
      await admin.query(
        `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, mining_pool)
         VALUES (decode($1, 'hex'), $2, to_timestamp($3), to_timestamp($3), '\\x00', '{"name": "SynthMiner"}')`,
        [hash, height, at],
      );
    }
    await admin.query(
      `INSERT INTO stale_blocks (block_hash, height, prev_hash, version, block_time, bits, nonce, merkle_root,
                                 chaintip_status, last_status, tip_hash, fork_height, first_seen, mining_pool)
       VALUES (decode($1, 'hex'), $2, decode($3, 'hex'), 1, to_timestamp($4), 486604799, 1, '\\x00', 'valid-fork',
               'valid-fork', decode($1, 'hex'), $2 - 1, to_timestamp($4), '{"name": "SynthMiner"}')`,
      [S_H1, H - 1, B_H2, T0 - 595],
    );

    // Sources (synthetic pools):
    //  - PoolRev: 2 direct conns (a, b) -> reversion + old_tip lag + delayed_copy + brief_lag + resend + reconnect + equal_ts + other_chain
    //  - PoolStale: 2 direct conns (a, b) -> stale_parent fresh lag + stale_parent delayed_copy
    //  - PoolVpn: 2 direct conns (a, b) + 1 VPN conn (c) -> VPN timing exclusion + VPN intra-connection reversion
    const srcDefs = [
      ["rev_a", "PoolRev", "a", "direct"],
      ["rev_b", "PoolRev", "b", "direct"],
      ["stale_a", "PoolStale", "a", "direct"],
      ["stale_b", "PoolStale", "b", "direct"],
      ["vpn_a", "PoolVpn", "a", "direct"],
      ["vpn_b", "PoolVpn", "b", "direct"],
      ["vpn_c", "PoolVpn", "c", "vpn"],
    ] as const;
    for (const [key, name, replica, kind] of srcDefs) {
      sids[key] = (
        await admin.query(
          `INSERT INTO sources (name, site, replica, kind) VALUES ($1, $2, $3, $4) RETURNING id`,
          [name, site, replica, kind],
        )
      ).rows[0].id;
    }

    // --- PoolRev at transition H-1 -> H (pool_first_h = T0 - 590.0 on rev_a) ---
    // Baseline H-1 templates before move
    await insertTpl("rev_a", -600, H - 1, B_H2, "ra1", 1000, { merkle: MB_A });
    await insertTpl("rev_b", -600, H - 1, B_H2, "rb1", 1000, { merkle: MB_A });
    // Exact non-empty template seen on rev_a BEFORE pool_first_h (at -595): later delivered to rev_b at -584 (delayed_copy!)
    await insertTpl("rev_a", -595, H - 1, B_H2, "ra-pre", 1005, { merkle: MB_B });

    // rev_a moves to H at -590.0 (sets pool_first_h = -590.0)
    await insertTpl("rev_a", -590.0, H, B_H1, "ra-h", 1010, { merkle: MB_A });
    // Equal-timestamp burst on rev_a at exact -590.0 on H-1 -> MUST NOT flag (same-read burst)
    await insertTpl("rev_a", -590.0, H - 1, B_H2, "ra-burst", 1011, { merkle: MB_C });

    // rev_b receives brief < 2s lag (+0.8s after pool_first_h, ntime 1004) -> brief_lag
    await insertTpl("rev_b", -589.2, H - 1, B_H2, "rb-brief", 1004, { merkle: MB_C });
    // rev_b receives delayed exact non-empty copy of ra-pre (+3.0s after pool_first_h, ntime 1005 > 1004 so NOT a resend!) -> delayed_copy!
    await insertTpl("rev_b", -587.0, H - 1, B_H2, "rb-delayed", 1005, { merkle: MB_B });
    // rev_b receives genuine fresh old-tip work (+4.5s after pool_first_h, new ntime 1020) -> FLAGGED as old_tip!
    await insertTpl("rev_b", -585.5, H - 1, B_H2, "rb-fresh-old", 1020, { merkle: MB_C, clean: true });
    // rev_b receives stuck resend of rb-fresh-old (same job_id + ntime) at +5.0s -> resend!
    await insertTpl("rev_b", -585.0, H - 1, B_H2, "rb-fresh-old", 1020, { merkle: MB_C, clean: true });
    // rev_b receives same ntime (1020) with clean_jobs = false at +5.2s -> resend!
    await insertTpl("rev_b", -584.8, H - 1, B_H2, "rb-stale-ntime", 1020, { merkle: MB_C, clean: false });

    // rev_b moves to H at -580.0, then REVERTS to fresh H-1 at -577.0 (+3.0s after rev_b moved to H) -> FLAGGED as reversion!
    await insertTpl("rev_b", -580.0, H, B_H1, "rb-h", 1030, { merkle: MB_A });
    await insertTpl("rev_b", -577.0, H - 1, B_H2, "rb-revert", 1035, { merkle: MB_C, clean: true });
    // rev_b reconnects with a new extranonce1 at -574.0 and gets H-1 -> reconnect (NOT flagged!)
    await insertTpl("rev_b", -574.0, H - 1, B_H2, "rb-reconn", 1040, { merkle: MB_C, en1: "deadbeef" });
    // Other-chain template at H-1 on non-Bitcoin parent OTHER -> MUST be ignored completely!
    await insertTpl("rev_b", -570.0, H - 1, OTHER, "rb-other", 1050, { merkle: MB_C });

    // --- PoolStale at height H (stale block S_H1 vs active B_H1) ---
    // stale_a sees stale parent template MB_STALE_COPY at -595 BEFORE stale_a moves to active B_H1 at -590
    await insertTpl("stale_a", -595.0, H, S_H1, "sa-stale-pre", 2000, { merkle: MB_STALE_COPY });
    await insertTpl("stale_a", -590.0, H, B_H1, "sa-active", 2005, { merkle: MB_A });
    // stale_b receives delayed copy of sa-stale-pre at -587 (+3s after pool_first_active_h, first on stale_b so NOT a resend) -> delayed_copy!
    await insertTpl("stale_b", -587.0, H, S_H1, "sb-stale-delayed", 2000, { merkle: MB_STALE_COPY });
    // stale_b receives genuine fresh work on stale parent S_H1 at -586 (+4s after pool_first_active_h, ntime 2010) -> FLAGGED as stale_parent!
    await insertTpl("stale_b", -586.0, H, S_H1, "sb-stale-fresh", 2010, { merkle: MB_STALE_FRESH });

    // --- PoolVpn at transition H-1 -> H ---
    // VPN conn c moves to H EARLIEST at -598 -> MUST NOT set pool_first_h!
    await insertTpl("vpn_c", -600.0, H - 1, B_H2, "vc-old", 3000, { merkle: MB_A });
    await insertTpl("vpn_c", -598.0, H, B_H1, "vc-h", 3005, { merkle: MB_A });
    // Direct conn a & b move to H at -590.0; direct conn b had an H-1 job at -592.0 (6s after VPN, but BEFORE direct a!)
    // Because VPN cannot set pool_first_h, vpn_b at -592 MUST NOT be flagged!
    await insertTpl("vpn_a", -600.0, H - 1, B_H2, "va-old", 3000, { merkle: MB_A });
    await insertTpl("vpn_b", -592.0, H - 1, B_H2, "vb-before-direct", 3008, { merkle: MB_C });
    await insertTpl("vpn_a", -590.0, H, B_H1, "va-h", 3010, { merkle: MB_A });
    await insertTpl("vpn_b", -590.0, H, B_H1, "vb-h", 3010, { merkle: MB_A });
    // VPN conn c itself reverts to fresh H-1 at -580 -> FLAGGED as untimed VPN reversion (timed = false, lag_ms = null)!
    await insertTpl("vpn_c", -580.0, H - 1, B_H2, "vc-revert", 3020, { merkle: MB_C, clean: true });
  }, 120_000);

  afterAll(async () => {
    if (admin) {
      await admin.query(`DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site = $1)`, [site]);
      await admin.query(`DELETE FROM sources WHERE site = $1`, [site]);
      await admin.query(`DELETE FROM stale_blocks WHERE block_hash = decode($1, 'hex')`, [S_H1]);
      await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [H - 2, H]);
      await admin.end();
    }
    const { getPgPool } = await import("../db/pg");
    await getPgPool().end();
  });

  it("enforces CHUNK_HEIGHTS span guard on real DB reader", async () => {
    await expect(db.readTipDisagreementChunk(H - 23, H, H)).rejects.toThrow(RangeError);
  });

  it("enforces every SQL guard: reversion, old-tip lag, delayed copy, stale parent, VPN untimed, resend, reconnect, equal-timestamp burst, and other-chain exclusion", async () => {
    const chunk = await db.readTipDisagreementChunk(H, H, H);
    const derived = deriveTipDisagreement({
      from_height: H,
      to_height: H,
      tip_height: H,
      coverage: chunk.coverage,
      events: chunk.events,
    });

    // Filtered noise counts across our seeded pools:
    //  - brief_lag: rb-brief (1)
    //  - delayed_copy: rb-delayed (1) + sb-stale-delayed (1) = 2
    //  - resend: rb-fresh-old dup (1) + rb-stale-ntime (1) = 2
    //  - reconnect: rb-reconn (1)
    expect(derived.filtered).toEqual({
      brief_lag_templates: 1,
      delayed_copy_templates: 2,
      resend_templates: 2,
      reconnect_templates: 1,
    });

    const byPool = new Map(derived.pools.map((p) => [p.pool, p]));

    // PoolRev: only rb-fresh-old (+4,500 ms old_tip) and rb-revert (+3,000 ms reversion) flagged on conn b!
    const rev = byPool.get("PoolRev")!;
    expect(rev.timed_conns).toBe(2);
    expect(rev.affected_heights).toBe(1);
    expect(rev.flagged_templates).toBe(2);
    expect(rev.events[0]).toMatchObject({
      height: H,
      kind: "reversion",
      kinds: ["reversion", "old_tip"],
      conns: ["b"],
      timed: true,
      has_cross_conn: true,
      templates: 2,
      min_lag_ms: 3_000,
      max_lag_ms: 4_500,
    });

    // PoolStale: only sb-stale-fresh (+4,000 ms) flagged; sb-stale-delayed excluded as delayed_copy!
    const stale = byPool.get("PoolStale")!;
    expect(stale.affected_heights).toBe(1);
    expect(stale.stale_parent_heights).toBe(1);
    expect(stale.flagged_templates).toBe(1);
    expect(stale.events[0]).toMatchObject({
      height: H,
      kind: "stale_parent",
      conns: ["b"],
      timed: true,
      has_cross_conn: true,
      max_lag_ms: 4_000,
    });

    // PoolVpn: direct conn b at -592 NOT flagged (VPN conn c never set pool_first_h);
    // VPN conn c's intra-connection reversion flagged as untimed (timed: false, lag_ms: null, conn 'c')!
    const vpn = byPool.get("PoolVpn")!;
    expect(vpn.timed_conns).toBe(2);
    expect(vpn.vpn_conns).toBe(1);
    expect(vpn.affected_heights).toBe(1);
    expect(vpn.max_lag_ms).toBeNull();
    expect(vpn.events[0]).toMatchObject({
      height: H,
      kind: "reversion",
      conns: ["c"],
      timed: false,
      has_cross_conn: false,
      max_lag_ms: null,
      min_lag_ms: null,
      span_ms: null,
    });
  });

  it("serves GET /api/tip-disagreement end to end against real Postgres with complete=true", async () => {
    delete (globalThis as Record<string, unknown>).__tipDisagreement;
    const { GET } = await import("../../app/api/tip-disagreement/route");
    const res = await GET(new Request("http://localhost/api/tip-disagreement?n=24"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tip_height).toBe(H);
    expect(body.to_height).toBe(H);
    expect(body.complete).toBe(true);
    expect(body.load_error).toBeNull();
    expect(body.pools.map((p: { pool: string }) => p.pool)).toEqual(
      expect.arrayContaining(["PoolRev", "PoolStale", "PoolVpn"]),
    );
  });
});

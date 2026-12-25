/**
 * lib/db/template-top.ts and /api/template-top against a migrated Postgres instance (as least-privilege `stratum_web`):
 * verifies decode bounds, per-height `template_height_windows` filtering (ignoring stuck out-of-window re-sends),
 * exact 32-byte txid slicing at positions 1/3/7/15, connection deduplication, off-mempool pos-1 vs missing-fee
 * separation, parent-block exclusion + CPFP `mempool_tx_inputs` ancestor-first ordering in the node mempool reference,
 * VPN-only fallback to `blocks_best`, chunk span guard, and active-chain tip clamping (`to_height <= tip`).
 * Skipped unless PG_TEST_HOST is set.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { aggregateTemplateTop } from "../templateTop";
import { isPgTestEnabled } from "./pgTestHelper";

const env = process.env;
const enabled = isPgTestEnabled();

describe.skipIf(!enabled)("lib/db/template-top (real database)", () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  // High above every other suite's heights so B2 (h + 1) is the active-chain tip while we hold TIP_LOCK
  const h = 12_500_000 + (run % 10_000) * 10;
  const T0 = 1_796_000_000 + run * 10;
  const site = `zz-ttop-${run}`;
  const bh = (tag: string) => (tag + run.toString(16).padStart(6, "0")).padEnd(64, "b");
  const B0 = bh("a0"); // height h - 1 (parent of h)
  const B1 = bh("a1"); // height h
  const B2 = bh("a2"); // height h + 1 (active-chain tip)
  const txHex = (n: number) => (run.toString(16).padStart(8, "0") + n.toString(16).padStart(56, "0"));
  const branch = (n: number) => txHex(n);

  let admin: Client;
  let db: typeof import("../db/template-top");
  const sids: Record<string, number> = {};

  beforeAll(async () => {
    Object.assign(process.env, {
      PG_HOST: env.PG_TEST_HOST,
      PG_PORT: env.PG_TEST_PORT ?? "5432",
      PG_DATABASE: env.PG_TEST_DATABASE ?? "stratum",
      PG_USER: env.PG_TEST_USER,
      PG_PASSWORD: env.PG_TEST_PASSWORD,
      PG_SSLMODE: "disable",
      ENABLE_HISTORICAL_DATA: "true",
    });
    db = await import("../db/template-top");
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query("SELECT pg_advisory_lock($1)", [72_010_261]);

    // Active chain blocks h - 1, h, h + 1 (tip is h + 1; h + 2 is above tip!)
    for (const [hash, height, at] of [
      [B0, h - 1, T0 - 600],
      [B1, h, T0],
      [B2, h + 1, T0 + 25_000], // far enough after h so h's window closes well before h + 1
    ] as const) {
      await admin.query(
        `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, mining_pool)
         VALUES (decode($1, 'hex'), $2, to_timestamp($3), to_timestamp($3), '\\x00', '{"name": "SynthPool"}')`,
        [hash, height, at],
      );
    }

    // Sources: FeedAlpha has 2 direct connections; FeedBeta has 1 direct; FeedVpn has 1 VPN-only connection
    for (const [key, name, replica, kind] of [
      ["a1", "FeedAlpha", "a", "direct"],
      ["a2", "FeedAlpha", "b", "direct"],
      ["b1", "FeedBeta", "a", "direct"],
      ["v1", "FeedVpn", "a", "vpn"],
    ] as const) {
      sids[key] = (
        await admin.query(
          `INSERT INTO sources (name, site, replica, kind) VALUES ($1, $2, $3, $4) RETURNING id`,
          [name, site, replica, kind],
        )
      ).rows[0].id;
    }

    // CPFP pair for height h with NON-ZERO MICROSECONDS (matching real ZMQ timestamps):
    //  - tx(1) = low-fee parent (own rate 2 sat/vB, ancestor_score 2)
    //  - tx(2) = high-fee child spending tx(1) (own rate 200 sat/vB, ancestor_score 101 -> HIGHEST score!)
    // Followed by tx(3)..tx(15) with scores 95, 90, ..., 35 (own rates equal to scores).
    // With exact microsecond `first_seen` matching and ancestor-first insertion:
    // pos1 = tx(1) (2 sat/vB), pos2 = tx(2) (200), pos3 = tx(3) (95), pos7 = tx(7) (75), pos15 = tx(15) (35)!
    await admin.query(
      `INSERT INTO mempool_txs (first_seen, first_seen_src, txid, vsize, fee, ancestor_count, ancestor_size, ancestor_fees)
       VALUES (to_timestamp($1) + interval '123456 microseconds', 'zmq', decode($2, 'hex'), 100, 200, 1, 100, 200),
              (to_timestamp($3) + interval '654321 microseconds', 'zmq', decode($4, 'hex'), 100, 20000, 2, 200, 20200)`,
      [T0 - 500, txHex(1), T0 - 450, txHex(2)],
    );
    await admin.query(
      `INSERT INTO mempool_tx_inputs (first_seen, txid, n, prevout_txid, prevout_vout)
       VALUES (to_timestamp($1) + interval '654321 microseconds', decode($2, 'hex'), 0, decode($3, 'hex'), 0)`,
      [T0 - 450, txHex(2), txHex(1)],
    );
    for (let i = 3; i <= 15; i++) {
      const rate = 95 - (i - 3) * 5;
      await admin.query(
        `INSERT INTO mempool_txs (first_seen, first_seen_src, txid, vsize, fee, ancestor_count, ancestor_size, ancestor_fees)
         VALUES (to_timestamp($1), 'zmq', decode($2, 'hex'), 100, $3, 1, 100, $3)`,
        [T0 - 500, txHex(i), rate * 100],
      );
    }
    // High-fee tx mined in parent block B0 (h - 1), closed slightly after T0 - 200 -> MUST be excluded from node_ref!
    await admin.query(
      `INSERT INTO mempool_txs (first_seen, first_seen_src, txid, vsize, fee, ancestor_count, ancestor_size, ancestor_fees,
                                removed_at, removal, removed_src, block_hash, block_height)
       VALUES (to_timestamp($1), 'zmq', decode($2, 'hex'), 100, 99900, 1, 100, 99900,
               to_timestamp($3), 'mined', 'zmq', hash_from_display($4), $5)`,
      [T0 - 700, txHex(900), T0 - 100, B0, h - 1],
    );
    // Low-fee tx for FeedBeta (0.5 sat/vB -> dip vs pos1=2 sat/vB!)
    await admin.query(
      `INSERT INTO mempool_txs (first_seen, first_seen_src, txid, vsize, fee, ancestor_count, ancestor_size, ancestor_fees)
       VALUES (to_timestamp($1), 'zmq', decode($2, 'hex'), 200, 100, 1, 200, 100)`,
      [T0 - 500, txHex(50)],
    );
    // Tx with fee NULL (left before getmempoolentry): counts as missing_fee, NOT pos1_not_in_mempool
    await admin.query(
      `INSERT INTO mempool_txs (first_seen, first_seen_src, txid)
       VALUES (to_timestamp($1), 'zmq', decode($2, 'hex'))`,
      [T0 - 500, txHex(51)],
    );
    // txHex(52) is NOT in mempool_txs at all -> pos1_not_in_mempool!

    const tpl = (sourceId: number, height: number, at: number, parentHex: string, branchesHex: string, job: string) =>
      admin.query(
        `INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2,
                                merkle_branches, version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length)
         VALUES (to_timestamp($1), $2, $3, $4, stratum_prev_hash_to_block_hash(decode($5, 'hex')),
                 '\\x01', '\\x02', decode($6, 'hex'), 536870912, 486604799, $1, true, '\\xc0ffee01', 4)`,
        [at, sourceId, height, job, parentHex, branchesHex],
      );

    // Set 1 (verified_to = 15): 5 branches, txids tx(1)..tx(15)
    const set1FullBranches = branch(1) + branch(201) + branch(202) + branch(203) + branch(204);
    const set1First4 = branch(1) + branch(201) + branch(202) + branch(203);
    const set1Txids = Array.from({ length: 15 }, (_, i) => txHex(i + 1)).join("");

    // FeedAlpha receives Set 1 on BOTH connection 'a' and connection 'b' (and an empty template that must be ignored)
    await tpl(sids.a1, h, T0 - 200, B0, set1FullBranches, "ja1");
    await tpl(sids.a2, h, T0 - 199, B0, set1FullBranches, "ja2");
    await tpl(sids.a1, h, T0 - 250, B0, "", "ja-empty");
    // Stuck re-send of a FeedBeta set for height h arriving 6 hours after block h (outside h's 2-hour window,
    // though inside the chunk union covering h..h+1!) -> MUST be excluded by template_height_windows!
    await tpl(sids.b1, h, T0 + 20_000, B0, set1FullBranches, "jb-stuck");

    // FeedBeta receives 3 sets inside h's window:
    await tpl(sids.b1, h, T0 - 180, B0, branch(50), "jb1"); // 0.5 sat/vB -> dip
    await tpl(sids.b1, h, T0 - 170, B0, branch(51), "jb2"); // in mempool, fee NULL
    await tpl(sids.b1, h, T0 - 160, B0, branch(52), "jb3"); // NOT in mempool -> pos1_not_in_mempool

    // Height h + 1: VPN-only source receives a template at T0 + 24_000 (not timeable) -> ref_time_ms must fall back to B2's seen_at (T0 + 25_000)!
    await tpl(sids.v1, h + 1, T0 + 24_000, B1, branch(50), "jv1");

    await admin.query(`INSERT INTO template_decode_heights (height, templates, sets) VALUES ($1, 5, 4), ($2, 1, 1), ($3, 1, 1)`, [
      h,
      h + 1,
      h + 2, // above active-chain tip (h + 1): /api/template-top must clamp to_height <= h + 1!
    ]);
    const insertDecode = (height: number, parentHex: string, branchesHex: string, bc: number, at: number, verifiedTo: number, txidsHex: string) =>
      admin.query(
        `INSERT INTO template_decodes (height, prev_hash, branches, branch_count, received_at, templates, candidates, verified_to, txids)
         VALUES ($1, stratum_prev_hash_to_block_hash(decode($2, 'hex')), decode($3, 'hex'), $4, to_timestamp($5), 1, 20, $6, decode($7, 'hex'))`,
        [height, parentHex, branchesHex, bc, at, verifiedTo, txidsHex],
      );
    await insertDecode(h, B0, set1First4, 5, T0 - 200, 15, set1Txids);
    await insertDecode(h, B0, branch(50), 1, T0 - 180, 1, txHex(50));
    await insertDecode(h, B0, branch(51), 1, T0 - 170, 1, txHex(51));
    await insertDecode(h, B0, branch(52), 1, T0 - 160, 1, txHex(52));
    await insertDecode(h + 1, B1, branch(50), 1, T0 + 24_000, 1, txHex(50));
    await insertDecode(h + 2, B2, branch(50), 1, T0 + 25_100, 1, txHex(50));
  }, 120_000);

  afterAll(async () => {
    if (admin) {
      await admin.query(`DELETE FROM template_decodes WHERE height BETWEEN $1 AND $2`, [h, h + 2]);
      await admin.query(`DELETE FROM template_decode_heights WHERE height BETWEEN $1 AND $2`, [h, h + 2]);
      await admin.query(`DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site = $1)`, [site]);
      await admin.query(`DELETE FROM sources WHERE site = $1`, [site]);
      await admin.query(`DELETE FROM mempool_tx_inputs WHERE first_seen BETWEEN to_timestamp($1) AND to_timestamp($2)`, [T0 - 800, T0]);
      await admin.query(`DELETE FROM mempool_txs WHERE first_seen BETWEEN to_timestamp($1) AND to_timestamp($2)`, [T0 - 800, T0]);
      await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [h - 1, h + 2]);
      await admin.end();
    }
    const { getPgPool } = await import("../db/pg");
    await getPgPool().end();
  });

  it("enforces CHUNK_HEIGHTS span guard and reads decode bounds + decoded_at watermarks", async () => {
    await expect(db.loadTemplateTopChunk(h, h + db.CHUNK_HEIGHTS, [h])).rejects.toThrow(RangeError);
    await expect(db.loadTemplateTopChunk(h + 1, h, [h])).rejects.toThrow(RangeError);
    const bounds = await db.getDecodeBounds();
    expect(bounds.max_height).toBeGreaterThanOrEqual(h + 2);
    const entries = await db.getDecodedHeights(h, h + 1);
    expect(entries.map((e) => e.height)).toEqual([h, h + 1]);
    expect(entries.every((e) => e.decoded_at_ms > 0)).toBe(true);
  });

  it("applies per-height windows, CPFP ancestor-first node_ref, VPN fallback, connection dedup, and off-mempool separation", async () => {
    const chunk = await db.loadTemplateTopChunk(h, h + 1, [h, h + 1]);
    expect(chunk).toHaveLength(2);

    const rowH = chunk[0];
    // Parent-block tx (999) excluded; CPFP parent tx(1) (2 sat/vB) inserted BEFORE high-fee child tx(2) (200 sat/vB)!
    expect(rowH.node_ref).toEqual({ 1: 2, 3: 95, 7: 75, 15: 35 });

    // Height h + 1 had only a VPN source (received at T0 + 24_000): must fall back to B2's seen_at (T0 + 25_000), never VPN time!
    const rowH1 = chunk[1];
    expect(rowH1.ref_time_ms).toBe((T0 + 25_000) * 1000);

    const agg = aggregateTemplateTop([rowH], [h], h, h + 1);
    expect(agg.undecoded_heights).toEqual([h + 1]);

    const alpha = agg.feeds.find((f) => f.feed === "FeedAlpha")!;
    // Both connections saw Set 1 -> deduplicated to 1 distinct set; empty template ignored; CPFP pos1=2 matches node_ref -> 0 dips!
    expect(alpha.sets).toBe(1);
    expect(alpha.pos1_not_in_mempool).toBe(0);
    expect(alpha.positions[1]).toMatchObject({ verified: 1, coverage: 1, measured: 1, p50: 2, dip_half: 0 });
    expect(alpha.positions[3]).toMatchObject({ verified: 1, coverage: 1, measured: 1, p50: 95 });
    expect(alpha.positions[7]).toMatchObject({ verified: 1, coverage: 1, measured: 1, p50: 75 });
    expect(alpha.positions[15]).toMatchObject({ verified: 1, coverage: 1, measured: 1, p50: 35 });

    const beta = agg.feeds.find((f) => f.feed === "FeedBeta")!;
    // Stuck re-send (jb-stuck) outside height h's window was dropped by template_height_windows -> only 3 sets, not 4!
    expect(beta.sets).toBe(3);
    expect(beta.pos1_not_in_mempool).toBe(1); // tx(52) absent from mempool_txs; tx(51) had fee NULL
    expect(beta.positions[1]).toMatchObject({ verified: 3, coverage: 1, measured: 1, missing_fee: 2, p50: 0.5, dip_half: 1 });
    expect(beta.positions[3]).toMatchObject({ verified: 0, coverage: 0, measured: 0 });
  });

  it("clamps /api/template-top strictly <= active-chain tip even if a decode row exists at tip + 1", async () => {
    const g = globalThis as Record<string, unknown>;
    delete g.__templateTop;
    const { GET } = await import("../../app/api/template-top/route");
    const res = await GET(new Request("http://localhost/api/template-top?range=36"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tip_height).toBe(h + 1);
    expect(body.to_height).toBe(h + 1);
    expect(body.heights.every((pt: { h: number }) => pt.h <= h + 1)).toBe(true);
  });
});

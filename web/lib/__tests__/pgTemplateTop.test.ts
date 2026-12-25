/**
 * lib/db/template-top.ts against a migrated Postgres instance (as least-privilege `stratum_web` role):
 * verifies template_decode_heights bounds, height_window-bounded templates -> template_decodes join,
 * exact 32-byte txid slicing at positions 1/3/7/15, connection deduplication, off-mempool pos-1 counting,
 * missing-fee separation, parent-block exclusion from the node mempool reference, and end-to-end aggregation.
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
  const h = 8_700_000 + (run % 10_000) * 10;
  const T0 = 1_796_000_000 + run * 10;
  const site = `zz-ttop-${run}`;
  const bh = (tag: string) => (tag + run.toString(16).padStart(6, "0")).padEnd(64, "b");
  const B0 = bh("a0"); // height h - 1 (parent)
  const B1 = bh("a1"); // height h
  const B2 = bh("a2"); // height h + 1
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
    });
    db = await import("../db/template-top");
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query("SELECT pg_advisory_lock($1)", [72_010_261]);

    // Active chain blocks h - 1, h, h + 1
    for (const [hash, height, at] of [
      [B0, h - 1, T0 - 600],
      [B1, h, T0],
      [B2, h + 1, T0 + 600],
    ] as const) {
      await admin.query(
        `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, mining_pool)
         VALUES (decode($1, 'hex'), $2, to_timestamp($3), to_timestamp($3), '\\x00', '{"name": "SynthPool"}')`,
        [hash, height, at],
      );
    }

    // Two feeds: FeedAlpha has two connections ('a' and 'b') to verify connection dedup; FeedBeta has one
    for (const [key, name, replica] of [
      ["a1", "FeedAlpha", "a"],
      ["a2", "FeedAlpha", "b"],
      ["b1", "FeedBeta", "a"],
    ] as const) {
      sids[key] = (
        await admin.query(`INSERT INTO sources (name, site, replica) VALUES ($1, $2, $3) RETURNING id`, [name, site, replica])
      ).rows[0].id;
    }

    // 15 alive mempool transactions for the node reference + FeedAlpha's verified positions 1..15:
    // tx(1)..tx(15) have ancestor_score = 100 - (i - 1) * 5 and own fee_rate = 100 - (i - 1) * 5 (vsize=100)
    // pos1=100, pos3=90, pos7=70, pos15=30 sat/vB
    for (let i = 1; i <= 15; i++) {
      const rate = 100 - (i - 1) * 5;
      await admin.query(
        `INSERT INTO mempool_txs (first_seen, first_seen_src, txid, vsize, fee, ancestor_size, ancestor_fees)
         VALUES (to_timestamp($1), 'zmq', decode($2, 'hex'), 100, $3, 100, $3)`,
        [T0 - 500, txHex(i), rate * 100],
      );
    }
    // One high-fee transaction mined in parent block B0 (h - 1), closed slightly after T0 - 200 -> MUST be excluded from node_ref!
    await admin.query(
      `INSERT INTO mempool_txs (first_seen, first_seen_src, txid, vsize, fee, ancestor_size, ancestor_fees,
                                removed_at, removal, removed_src, block_hash, block_height)
       VALUES (to_timestamp($1), 'zmq', decode($2, 'hex'), 100, 99900, 100, 99900,
               to_timestamp($3), 'mined', 'zmq', hash_from_display($4), $5)`,
      [T0 - 700, txHex(900), T0 - 100, B0, h - 1],
    );
    // Low-fee tx for FeedBeta (dip: 10 sat/vB vs node_ref pos1=100)
    await admin.query(
      `INSERT INTO mempool_txs (first_seen, first_seen_src, txid, vsize, fee, ancestor_size, ancestor_fees)
       VALUES (to_timestamp($1), 'zmq', decode($2, 'hex'), 100, 1000, 100, 1000)`,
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

    // Set 1 (verified_to = 15): 5 branches (first 4 stored in template_decodes.branches)
    const set1FullBranches = branch(1) + branch(201) + branch(202) + branch(203) + branch(204);
    const set1First4 = branch(1) + branch(201) + branch(202) + branch(203);
    const set1Txids = Array.from({ length: 15 }, (_, i) => txHex(i + 1)).join("");

    // FeedAlpha receives Set 1 on BOTH connection 'a' and connection 'b' (and an empty template that must be ignored)
    await tpl(sids.a1, h, T0 - 200, B0, set1FullBranches, "ja1");
    await tpl(sids.a2, h, T0 - 199, B0, set1FullBranches, "ja2");
    await tpl(sids.a1, h, T0 - 250, B0, "", "ja-empty");

    // FeedBeta receives 3 sets at height h:
    //  - Set 2 (verified_to = 1): txHex(50) (10 sat/vB -> dip!)
    //  - Set 3 (verified_to = 1): txHex(51) (in mempool, fee NULL)
    //  - Set 4 (verified_to = 1): txHex(52) (NOT in mempool -> pos1_not_in_mempool)
    await tpl(sids.b1, h, T0 - 180, B0, branch(50), "jb1");
    await tpl(sids.b1, h, T0 - 170, B0, branch(51), "jb2");
    await tpl(sids.b1, h, T0 - 160, B0, branch(52), "jb3");

    await admin.query(`INSERT INTO template_decode_heights (height, templates, sets) VALUES ($1, 5, 4)`, [h]);
    const insertDecode = (branchesHex: string, bc: number, at: number, verifiedTo: number, txidsHex: string) =>
      admin.query(
        `INSERT INTO template_decodes (height, prev_hash, branches, branch_count, received_at, templates, candidates, verified_to, txids)
         VALUES ($1, stratum_prev_hash_to_block_hash(decode($2, 'hex')), decode($3, 'hex'), $4, to_timestamp($5), 1, 20, $6, decode($7, 'hex'))`,
        [h, B0, branchesHex, bc, at, verifiedTo, txidsHex],
      );
    await insertDecode(set1First4, 5, T0 - 200, 15, set1Txids);
    await insertDecode(branch(50), 1, T0 - 180, 1, txHex(50));
    await insertDecode(branch(51), 1, T0 - 170, 1, txHex(51));
    await insertDecode(branch(52), 1, T0 - 160, 1, txHex(52));
  }, 120_000);

  afterAll(async () => {
    if (admin) {
      await admin.query(`DELETE FROM template_decodes WHERE height BETWEEN $1 AND $2`, [h, h + 1]);
      await admin.query(`DELETE FROM template_decode_heights WHERE height BETWEEN $1 AND $2`, [h, h + 1]);
      await admin.query(`DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site = $1)`, [site]);
      await admin.query(`DELETE FROM sources WHERE site = $1`, [site]);
      await admin.query(`DELETE FROM mempool_txs WHERE first_seen BETWEEN to_timestamp($1) AND to_timestamp($2)`, [T0 - 800, T0]);
      await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [h - 1, h + 1]);
      await admin.end();
    }
    const { getPgPool } = await import("../db/pg");
    await getPgPool().end();
  });

  it("reads decode bounds and decoded heights inside [h, h + 1]", async () => {
    const bounds = await db.getDecodeBounds();
    expect(bounds.max_height).toBeGreaterThanOrEqual(h);
    expect(await db.getDecodedHeights(h, h + 1)).toEqual([h]);
  });

  it("slices positions 1/3/7/15, deduplicates connections, excludes parent block from node_ref, and separates off-mempool vs missing fee", async () => {
    const chunk = await db.loadTemplateTopChunk(h, h, [h]);
    expect(chunk).toHaveLength(1);
    const row = chunk[0];
    // Parent-block tx (999 sat/vB) was excluded; node_ref reflects alive txs tx(1)..tx(15)
    expect(row.node_ref).toEqual({ 1: 100, 3: 90, 7: 70, 15: 30 });

    const agg = aggregateTemplateTop(chunk, [h], h, h + 1);
    expect(agg.undecoded_heights).toEqual([h + 1]);

    const alpha = agg.feeds.find((f) => f.feed === "FeedAlpha")!;
    // Both connections saw Set 1 -> deduplicated to 1 distinct set (empty template ignored)
    expect(alpha.sets).toBe(1);
    expect(alpha.pos1_not_in_mempool).toBe(0);
    expect(alpha.positions[1]).toMatchObject({ verified: 1, coverage: 1, measured: 1, p50: 100, dip_half: 0 });
    expect(alpha.positions[3]).toMatchObject({ verified: 1, coverage: 1, measured: 1, p50: 90 });
    expect(alpha.positions[7]).toMatchObject({ verified: 1, coverage: 1, measured: 1, p50: 70 });
    expect(alpha.positions[15]).toMatchObject({ verified: 1, coverage: 1, measured: 1, p50: 30 });

    const beta = agg.feeds.find((f) => f.feed === "FeedBeta")!;
    expect(beta.sets).toBe(3);
    expect(beta.pos1_not_in_mempool).toBe(1); // tx(52) absent from mempool_txs; tx(51) had fee NULL
    expect(beta.positions[1]).toMatchObject({ verified: 3, coverage: 1, measured: 1, missing_fee: 2, p50: 10, dip_half: 1 });
    expect(beta.positions[3]).toMatchObject({ verified: 0, coverage: 0, measured: 0 });
  });
});

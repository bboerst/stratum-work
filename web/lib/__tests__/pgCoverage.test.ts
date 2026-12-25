/**
 * /api/coverage (app/api/coverage/route.ts; lib/db/coverage.ts, lib/coverage.ts) against a real, migrated
 * TimescaleDB database as the least-privilege `stratum_web` role.
 *
 * Seeds synthetic feeds and closed heights inside a high epoch (above other suites), exercising:
 *   - multi-pool_id aggregation per (height, feed) (a feed paying two pools in one height counts once for coverage,
 *     summing templates);
 *   - collection-wide outage (contiguous heights with templates = 0 in template_set_heights);
 *   - uncounted height (missing row in template_set_heights);
 *   - per-feed internal gap, leading gap (feed preexisting before the 144-block window), and trailing silence;
 *   - data-driven collector site-change marker from sources.first_seen_at;
 *   - tip clamping (a counted row above blocks_best tip is never served) and POOL_BLACKLIST history inclusion;
 *   - invalid range (400) validation.
 *
 * Holds TIP_LOCK (shared with pgForks, pgBlocksBest, pgTemplateProviders, pgExclusionInvariant) while its blocks exist.
 * Skipped unless PG_TEST_HOST is configured (run via `cd web && npm run test:pg -- lib/__tests__/pgCoverage.test.ts`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { isPgTestEnabled } from "./pgTestHelper";
import type { CoverageResponse } from "../coverage";

const env = process.env;
const enabled = isPgTestEnabled();
const TIP_LOCK = 72_010_261;

describe.skipIf(!enabled)("Postgres collection coverage (/api/coverage)", () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  // High height range distinct from pgTemplateProviders (4900+) and pgExclusionInvariant (5500+)
  const E = 6_100 + (run % 300);
  const BASE = E * 2016;
  // Seed 200 heights: BASE .. BASE + 199 (tip at BASE + 199; extra unserved row at BASE + 200 above tip)
  const TIP = BASE + 199;
  const tag = `wcov${run}`;
  const FA = `${tag}-alpha`;
  const FB = `${tag}-beta`;
  const FC = `${tag}-gamma`;
  const SITE_A = `zz-cov-a-${run}`;
  const SITE_B = `zz-cov-b-${run}`;
  const T0 = 1_790_000_000;
  let admin: Client;

  async function callRoute(qs: string, blacklist = ""): Promise<{ status: number; body: CoverageResponse & { error?: string } }> {
    vi.resetModules();
    const g = globalThis as Record<string, unknown>;
    delete g.__coverage;
    delete g.__coverageFeedBounds;
    Object.assign(process.env, {
      PG_HOST: env.PG_TEST_HOST,
      PG_PORT: env.PG_TEST_PORT ?? "5432",
      PG_DATABASE: env.PG_TEST_DATABASE ?? "stratum",
      PG_USER: env.PG_TEST_USER,
      PG_PASSWORD: env.PG_TEST_PASSWORD,
      PG_SSLMODE: "disable",
      POOL_BLACKLIST: blacklist,
      ENABLE_HISTORICAL_DATA: "true",
    });
    try {
      const m = await import("../../app/api/coverage/route");
      const res = await m.GET(new Request(`http://localhost/api/coverage${qs ? `?${qs}` : ""}`));
      const body = (await res.json()) as CoverageResponse & { error?: string };
      return { status: res.status, body };
    } finally {
      const { getPgPool } = await import("../db/pg");
      await getPgPool().end();
      delete (global as unknown as { stratumPgPool?: unknown }).stratumPgPool;
    }
  }

  async function cleanup() {
    for (const t of ["template_set_feeds", "template_set_heights"]) {
      await admin.query(`DELETE FROM ${t} WHERE height BETWEEN $1 AND $2`, [BASE, TIP + 5]);
    }
    await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [BASE, TIP + 5]);
    await admin.query(`DELETE FROM sources WHERE site IN ($1, $2)`, [SITE_A, SITE_B]);
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query("SELECT pg_advisory_lock($1)", [TIP_LOCK]);
    await cleanup();

    // Seed active-chain blocks BASE .. TIP (200 blocks, 600s apart)
    for (let h = BASE; h <= TIP; h++) {
      const hashHex = h.toString(16).padStart(16, "0") + "cd".repeat(24);
      const t = T0 + (h - BASE) * 600;
      await admin.query(
        `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, mining_pool)
         VALUES (decode($1, 'hex'), $2, to_timestamp($3), to_timestamp($3), '\\x00', '{"name":"Unknown"}'::jsonb)`,
        [hashHex, h, t],
      );
    }

    // Two collector sites: SITE_A at BASE, SITE_B added mid-range at BASE + 150
    await admin.query(
      `INSERT INTO sources (name, site, replica, first_seen_at) VALUES ($1, $2, 'a', to_timestamp($3))`,
      [FA, SITE_A, T0],
    );
    await admin.query(
      `INSERT INTO sources (name, site, replica, first_seen_at) VALUES ($1, $2, 'a', to_timestamp($3))`,
      [FA, SITE_B, T0 + 150 * 600],
    );

    // Counted heights:
    // - BASE + 100 .. BASE + 104 (5 heights): collection-wide outage (templates = 0 in template_set_heights)
    // - BASE + 120 (1 height): uncounted (NO row in template_set_heights)
    // - TIP + 1: above tip (must be clamped out by blocks_best tip)
    for (let h = BASE; h <= TIP + 1; h++) {
      if (h === BASE + 120) continue;
      const isOutage = h >= BASE + 100 && h <= BASE + 104;
      await admin.query(
        `INSERT INTO template_set_heights (height, templates) VALUES ($1, $2)`,
        [h, isOutage ? 0 : 25],
      );
      if (isOutage) continue;

      const t = T0 + (h - BASE) * 600;

      // Feed Alpha: covers all non-outage counted heights, EXCEPT:
      //  - leading gap in 144-block window [BASE + 56 .. BASE + 58] (3 heights; Alpha existed since BASE!)
      //  - at BASE + 150, Alpha has TWO rows (pool_id 1 and pool_id 2) -> must count as 1 covered height, templates summed!
      const inAlphaLeadGap = h >= BASE + 56 && h <= BASE + 58;
      if (!inAlphaLeadGap) {
        if (h === BASE + 150) {
          await admin.query(
            `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
             VALUES ($1, $2, 1, 5, 10, to_timestamp($3), to_timestamp($3)),
                    ($1, $2, 2, 3, 7, to_timestamp($3), to_timestamp($3))`,
            [h, FA, t],
          );
        } else {
          await admin.query(
            `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
             VALUES ($1, $2, NULL, 5, 10, to_timestamp($3), to_timestamp($3))`,
            [h, FA, t],
          );
        }
      }

      // Feed Beta: starts inside 144-block window at BASE + 70, misses internal gap [BASE + 80 .. BASE + 82] (3 heights),
      // and stops at BASE + 189 (trailing silence of 10 counted heights BASE + 190 .. BASE + 199).
      if (h >= BASE + 70 && h <= BASE + 189 && !(h >= BASE + 80 && h <= BASE + 82)) {
        await admin.query(
          `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
           VALUES ($1, $2, NULL, 4, 8, to_timestamp($3), to_timestamp($3))`,
          [h, FB, t],
        );
      }

      // Feed Gamma: active only at BASE .. BASE + 20 (outside the last 144 blocks window [BASE + 56 .. BASE + 199])
      if (h <= BASE + 20) {
        await admin.query(
          `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
           VALUES ($1, $2, NULL, 2, 4, to_timestamp($3), to_timestamp($3))`,
          [h, FC, t],
        );
      }
    }
  }, 60_000);

  afterAll(async () => {
    if (!admin) return;
    await cleanup();
    await admin.end();
  });

  it("rejects invalid range with 400", async () => {
    const res = await callRoute("range=999");
    expect(res.status).toBe(400);
  });

  it("computes exact outages, uncounted heights, leading/internal/trailing gaps, multi-pool_id dedup, and site markers on range=144", async () => {
    // Last 144 heights ending at TIP (BASE + 199) => [BASE + 56 .. BASE + 199]
    const { status, body } = await callRoute("range=144");
    expect(status).toBe(200);
    expect(body.range).toBe("144");
    expect(body.tip_height).toBe(TIP);
    expect(body.from_height).toBe(BASE + 56);
    expect(body.to_height).toBe(TIP); // TIP + 1 clamped out!
    expect(body.bucket_size).toBe(1);
    expect(body.buckets.length).toBe(144);

    // Collection-wide outages in [BASE + 56 .. BASE + 199]:
    //  1) [BASE + 100 .. BASE + 104]: 5 heights with templates = 0
    //  2) [BASE + 120 .. BASE + 120]: 1 uncounted height
    expect(body.all_feeds.total_heights).toBe(144);
    expect(body.all_feeds.counted_heights).toBe(143);
    expect(body.all_feeds.uncounted_heights).toBe(1);
    expect(body.all_feeds.covered_heights).toBe(138);
    expect(body.all_feeds.outage_count).toBe(2);
    expect(body.all_feeds.longest_outage_heights).toBe(5);
    expect(body.all_feeds.outages).toEqual([
      expect.objectContaining({ start_height: BASE + 100, end_height: BASE + 104, missing_heights: 5, all_uncounted: false }),
      expect.objectContaining({ start_height: BASE + 120, end_height: BASE + 120, missing_heights: 1, all_uncounted: true }),
    ]);

    // Feeds active in 144-block window: Alpha and Beta (Gamma ended at BASE + 20)
    const alpha = body.feeds.find((f) => f.feed === FA)!;
    const beta = body.feeds.find((f) => f.feed === FB)!;
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    expect(body.feeds.find((f) => f.feed === FC)).toBeUndefined();
    expect(body.total_feeds_in_history).toBeGreaterThanOrEqual(3);

    // Alpha existed before BASE + 56 -> leading gap [BASE + 56 .. BASE + 58] (3h) + outage [BASE + 100 .. BASE + 104] (5h)
    // Total counted in window = 143; covered = 143 - 3 - 5 = 135; uncounted height BASE + 120 is skipped by counted seq!
    expect(alpha.global_first_height).toBe(BASE);
    expect(alpha.first_height).toBe(BASE + 59);
    expect(alpha.last_height).toBe(TIP);
    expect(alpha.covered_heights).toBe(135);
    expect(alpha.total_heights_in_span).toBe(143);
    expect(alpha.gap_count).toBe(2);
    expect(alpha.longest_gap_heights).toBe(5);
    expect(alpha.trailing_silent_heights).toBe(0);
    expect(alpha.gaps).toEqual([
      expect.objectContaining({ start_height: BASE + 56, end_height: BASE + 58, missing_heights: 3 }),
      expect.objectContaining({ start_height: BASE + 100, end_height: BASE + 104, missing_heights: 5 }),
    ]);
    // Multi-pool_id height BASE + 150 (bucket index 150 - 56 = 94): covered = 1 (not 2!), templates = 10 + 7 = 17
    expect(alpha.bucket_covered[94]).toBe(1);
    expect(alpha.bucket_templates[94]).toBe(17);

    // Beta started inside the window at BASE + 70 (NOT preexisting!) and stopped at BASE + 189:
    //  - NO leading gap for BASE + 56..69!
    //  - Internal gaps: [BASE + 80..82] (3h) and [BASE + 100..104] (5h)
    //  - Counted heights in [BASE + 70 .. BASE + 189]: 120 heights minus uncounted BASE + 120 = 119
    //  - Covered = 119 - 3 - 5 = 111
    //  - Trailing silence: BASE + 190 .. BASE + 199 = 10 counted heights
    expect(beta.first_height).toBe(BASE + 70);
    expect(beta.last_height).toBe(BASE + 189);
    expect(beta.total_heights_in_span).toBe(119);
    expect(beta.covered_heights).toBe(111);
    expect(beta.gap_count).toBe(2);
    expect(beta.longest_gap_heights).toBe(5);
    expect(beta.trailing_silent_heights).toBe(10);
    expect(beta.gaps).toEqual([
      expect.objectContaining({ start_height: BASE + 80, end_height: BASE + 82, missing_heights: 3 }),
      expect.objectContaining({ start_height: BASE + 100, end_height: BASE + 104, missing_heights: 5 }),
    ]);

    // Data-driven site-change marker for SITE_B at BASE + 150
    expect(body.site_changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ site: SITE_B, height: BASE + 150 })]),
    );
  }, 30_000);

  it("includes excluded feeds because coverage only reads closed heights <= tip", async () => {
    const { status, body } = await callRoute("range=144", FA);
    expect(status).toBe(200);
    expect(body.feeds.some((f) => f.feed === FA)).toBe(true);
    expect(body.to_height).toBeLessThanOrEqual(body.tip_height);
  }, 30_000);
});

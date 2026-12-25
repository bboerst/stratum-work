/**
 * /api/coverage (app/api/coverage/route.ts; lib/db/coverage.ts, lib/coverage.ts) against a real, migrated
 * TimescaleDB database as the least-privilege `stratum_web` role.
 *
 * Seeds synthetic feeds and closed heights inside a high epoch (above other suites), exercising:
 *   - multi-pool_id aggregation per (height, feed) (a feed paying two pools in one height counts once for coverage,
 *     summing templates);
 *   - collection-wide outage (contiguous heights with templates = 0) directly adjacent to an uncounted height
 *     (missing template_set_heights row), verifying they stay two distinct runs (all_uncounted false vs true);
 *   - All-feeds coverage_pct dividing by counted_heights (not penalized by uncounted_heights);
 *   - per-feed internal gap, leading gap (preexisting feed), trailing silence, and silent-whole-window feed (0% row);
 *   - data-driven direct collector site-change marker from sources.first_seen_at, ignoring kind='vpn' additions;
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
import { feedBucketStatus } from "../../visuals/coverage/selectors";

const env = process.env;
const enabled = isPgTestEnabled();
const TIP_LOCK = 72_010_261;

describe.skipIf(!enabled)("Postgres collection coverage (/api/coverage)", () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  // High height range distinct from pgTemplateProviders (4900+) and pgExclusionInvariant (5500+)
  const E = 6_100 + (run % 300);
  const BASE = E * 2016;
  // Seed 605 heights: BASE .. BASE + 604 so range=2016 uses bucket_size = 3 (ceil(605/300) = 3)
  // while range=144 covers [BASE + 461 .. BASE + 604] with bucket_size = 1.
  // Tip at BASE + 604; extra unserved row at BASE + 605 above tip.
  const SPAN = 605;
  const TIP = BASE + SPAN - 1;       // BASE + 604
  const W144_FROM = TIP - 143;       // BASE + 461
  const tag = `wcov${run}`;
  const FA = `${tag}-alpha`;
  const FB = `${tag}-beta`;
  const FC = `${tag}-gamma`;
  const FD = `${tag}-delta`;         // ends mid-bucket across an uncounted hole on range=2016 (bucket_size = 3)
  const SITE_A = `zz-cov-a-${run}`;
  const SITE_B = `zz-cov-b-${run}`;
  const SITE_VPN = `zz-cov-vpn-${run}`;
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
    await admin.query(`DELETE FROM sources WHERE site IN ($1, $2, $3)`, [SITE_A, SITE_B, SITE_VPN]);
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query("SELECT pg_advisory_lock($1)", [TIP_LOCK]);
    await cleanup();

    // Bulk-seed 605 active-chain blocks BASE .. TIP (600s apart)
    await admin.query(
      `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, mining_pool)
       SELECT decode(lpad(to_hex(h), 16, '0') || repeat('cd', 24), 'hex'),
              h,
              to_timestamp($2::bigint + (h - $1)::bigint * 600),
              to_timestamp($2::bigint + (h - $1)::bigint * 600),
              '\\x00'::bytea,
              '{"name":"Unknown"}'::jsonb
         FROM generate_series($1::int, $3::int) AS h`,
      [BASE, T0, TIP],
    );

    // Primary direct sites (kind IS NULL): SITE_A at BASE, SITE_B added mid-range at W144_FROM + 94;
    // plus a VPN site (kind = 'vpn') added at W144_FROM + 104 which must NOT produce a site-change marker.
    await admin.query(
      `INSERT INTO sources (name, site, replica, kind, first_seen_at)
       VALUES ($1, $2, 'a', NULL, to_timestamp($5)),
              ($1, $3, 'a', NULL, to_timestamp($6)),
              ($1, $4, 'a', 'vpn', to_timestamp($7))`,
      [FA, SITE_A, SITE_B, SITE_VPN, T0, T0 + (W144_FROM + 94 - BASE) * 600, T0 + (W144_FROM + 104 - BASE) * 600],
    );

    // Counted heights (BASE .. TIP + 1):
    // - BASE + 10 (inside 3-height bucket [BASE + 9 .. BASE + 11] on range=2016): uncounted hole for partial-edge test!
    // - W144_FROM + 44 .. W144_FROM + 48 (5 heights): collection-wide outage (templates = 0)
    // - W144_FROM + 49 (1 height): uncounted DIRECTLY ADJACENT to the 5-height outage!
    // - TIP + 1: above tip (must be clamped out by blocks_best tip)
    const OUT_START = W144_FROM + 44;
    const OUT_END = W144_FROM + 48;
    const ADJ_UNCOUNTED = W144_FROM + 49;
    const EDGE_UNCOUNTED = BASE + 10;

    await admin.query(
      `INSERT INTO template_set_heights (height, templates)
       SELECT h, CASE WHEN h BETWEEN $3 AND $4 THEN 0 ELSE 25 END
         FROM generate_series($1::int, $2::int) AS h
        WHERE h NOT IN ($5, $6)`,
      [BASE, TIP + 1, OUT_START, OUT_END, ADJ_UNCOUNTED, EDGE_UNCOUNTED],
    );

    // Feed Alpha: covers all non-outage counted heights, EXCEPT leading gap [W144_FROM .. W144_FROM + 2] (3 heights);
    // at W144_FROM + 94, Alpha has TWO pool_id rows (1 and 2) -> counts as 1 covered height, templates summed (10 + 7 = 17).
    await admin.query(
      `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
       SELECT tsh.height, $1, NULL, 5, 10,
              to_timestamp($2::bigint + (tsh.height - $3)::bigint * 600),
              to_timestamp($2::bigint + (tsh.height - $3)::bigint * 600)
         FROM template_set_heights tsh
        WHERE tsh.height BETWEEN $3 AND $4
          AND tsh.templates > 0
          AND NOT (tsh.height BETWEEN $5 AND $6)
          AND tsh.height <> $7`,
      [FA, T0, BASE, TIP + 1, W144_FROM, W144_FROM + 2, W144_FROM + 94],
    );
    const tMulti = T0 + (W144_FROM + 94 - BASE) * 600;
    await admin.query(
      `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
       VALUES ($1, $2, 1, 5, 10, to_timestamp($3), to_timestamp($3)),
              ($1, $2, 2, 3, 7, to_timestamp($3), to_timestamp($3))`,
      [W144_FROM + 94, FA, tMulti],
    );

    // Feed Beta: starts inside 144-block window at W144_FROM + 14, misses internal gap [W144_FROM + 24 .. +26] (3h),
    // stops at TIP - 10 (trailing silence of 10 counted heights).
    await admin.query(
      `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
       SELECT tsh.height, $1, NULL, 4, 8,
              to_timestamp($2::bigint + (tsh.height - $3)::bigint * 600),
              to_timestamp($2::bigint + (tsh.height - $3)::bigint * 600)
         FROM template_set_heights tsh
        WHERE tsh.height BETWEEN $4 AND $5
          AND tsh.templates > 0
          AND NOT (tsh.height BETWEEN $6 AND $7)`,
      [FB, T0, BASE, W144_FROM + 14, TIP - 10, W144_FROM + 24, W144_FROM + 26],
    );

    // Feed Gamma: active only at BASE .. BASE + 20 (silent for entire last-144-blocks window)
    await admin.query(
      `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
       SELECT tsh.height, $1, NULL, 2, 4,
              to_timestamp($2::bigint + (tsh.height - $3)::bigint * 600),
              to_timestamp($2::bigint + (tsh.height - $3)::bigint * 600)
         FROM template_set_heights tsh
        WHERE tsh.height BETWEEN $3 AND $4
          AND tsh.templates > 0`,
      [FC, T0, BASE, BASE + 20],
    );

    // Feed Delta: covers BASE .. BASE + 13. With BASE + 12 deleted from template_set_heights, bucket 4 on range=2016
    // (bucket_size = 3) is [BASE + 12 (uncounted), BASE + 13 (counted), BASE + 14 (counted)] (bucket.counted_heights = 2),
    // while Delta's overlap [12, 13] has only 1 counted height (BASE + 13) -> end_bucket_counted must equal 1!
    await admin.query(`DELETE FROM template_set_heights WHERE height = $1`, [BASE + 12]);
    await admin.query(`DELETE FROM template_set_feeds WHERE height = $1`, [BASE + 12]);
    await admin.query(
      `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
       SELECT tsh.height, $1, NULL, 3, 6,
              to_timestamp($2::bigint + (tsh.height - $3)::bigint * 600),
              to_timestamp($2::bigint + (tsh.height - $3)::bigint * 600)
         FROM template_set_heights tsh
        WHERE tsh.height BETWEEN $3 AND $4
          AND tsh.templates > 0`,
      [FD, T0, BASE, BASE + 13],
    );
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

  it("splits adjacent outage/uncounted runs, computes exact gaps, includes silent feeds, and filters VPN site markers", async () => {
    // Last 144 heights ending at TIP (BASE + 604) => [W144_FROM .. TIP]
    const { status, body } = await callRoute("range=144");
    expect(status).toBe(200);
    expect(body.range).toBe("144");
    expect(body.tip_height).toBe(TIP);
    expect(body.from_height).toBe(W144_FROM);
    expect(body.to_height).toBe(TIP); // TIP + 1 clamped out!
    expect(body.bucket_size).toBe(1);
    expect(body.buckets.length).toBe(144);

    // Adjacent outage [W144_FROM + 44 .. +48] (templates = 0) and uncounted [W144_FROM + 49] MUST stay two distinct runs!
    expect(body.all_feeds.total_heights).toBe(144);
    expect(body.all_feeds.counted_heights).toBe(143);
    expect(body.all_feeds.uncounted_heights).toBe(1);
    expect(body.all_feeds.covered_heights).toBe(138);
    // Coverage % divides by counted_heights (138 / 143 = 96.50%), NOT penalized by uncounted_heights
    expect(body.all_feeds.coverage_pct).toBe(96.5);
    expect(body.all_feeds.outage_count).toBe(1);
    expect(body.all_feeds.outage_run_count).toBe(2);
    expect(body.all_feeds.longest_outage_heights).toBe(5);
    expect(body.all_feeds.outages).toEqual([
      expect.objectContaining({ start_height: W144_FROM + 44, end_height: W144_FROM + 48, missing_heights: 5, all_uncounted: false }),
      expect.objectContaining({ start_height: W144_FROM + 49, end_height: W144_FROM + 49, missing_heights: 1, all_uncounted: true }),
    ]);

    // Alpha and Beta are active; Gamma (silent across the entire 144-block window) stays listed at 0% rather than vanishing!
    const alpha = body.feeds.find((f) => f.feed === FA)!;
    const beta = body.feeds.find((f) => f.feed === FB)!;
    const gamma = body.feeds.find((f) => f.feed === FC)!;
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    expect(gamma).toBeDefined();
    expect(body.feeds.indexOf(alpha)).toBeLessThan(body.feeds.indexOf(gamma));
    expect(body.feeds.indexOf(beta)).toBeLessThan(body.feeds.indexOf(gamma));

    // Alpha existed before W144_FROM -> leading gap [W144_FROM .. +2] (3h) + outage [+44 .. +48] (5h)
    expect(alpha.global_first_height).toBe(BASE);
    expect(alpha.first_height).toBe(W144_FROM + 3);
    expect(alpha.last_height).toBe(TIP);
    expect(alpha.covered_heights).toBe(135);
    expect(alpha.total_heights_in_span).toBe(143);
    expect(alpha.gap_count).toBe(2);
    expect(alpha.longest_gap_heights).toBe(5);
    expect(alpha.trailing_silent_heights).toBe(0);
    expect(alpha.gaps).toEqual([
      expect.objectContaining({ start_height: W144_FROM, end_height: W144_FROM + 2, missing_heights: 3 }),
      expect.objectContaining({ start_height: W144_FROM + 44, end_height: W144_FROM + 48, missing_heights: 5 }),
    ]);
    // Multi-pool_id height W144_FROM + 94 (bucket index 94): covered = 1 (not 2!), templates = 10 + 7 = 17
    expect(alpha.bucket_covered[94]).toBe(1);
    expect(alpha.bucket_templates[94]).toBe(17);

    // Beta started inside the window at W144_FROM + 14 (NOT preexisting!) and stopped at TIP - 10:
    //  - Counted heights in [W144_FROM + 14 .. TIP - 10]: 120 minus uncounted W144_FROM + 49 = 119
    //  - Internal gaps: [+24..+26] (3h) and [+44..+48] (5h); Covered = 111; Trailing silence = 10
    expect(beta.first_height).toBe(W144_FROM + 14);
    expect(beta.last_height).toBe(TIP - 10);
    expect(beta.total_heights_in_span).toBe(119);
    expect(beta.covered_heights).toBe(111);
    expect(beta.gap_count).toBe(2);
    expect(beta.longest_gap_heights).toBe(5);
    expect(beta.trailing_silent_heights).toBe(10);
    expect(beta.gaps).toEqual([
      expect.objectContaining({ start_height: W144_FROM + 24, end_height: W144_FROM + 26, missing_heights: 3 }),
      expect.objectContaining({ start_height: W144_FROM + 44, end_height: W144_FROM + 48, missing_heights: 5 }),
    ]);

    // Gamma was silent across all 143 counted heights in the 144-block window
    expect(gamma).toMatchObject({
      first_height: null,
      last_height: null,
      global_first_height: BASE,
      global_last_height: BASE + 20,
      covered_heights: 0,
      total_heights_in_span: 0,
      coverage_pct: 0,
      trailing_silent_heights: 143,
    });

    // Direct collector site SITE_B appears at W144_FROM + 94; VPN site SITE_VPN is excluded
    expect(body.site_changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ site: SITE_B, height: W144_FROM + 94 })]),
    );
    expect(body.site_changes.some((s) => s.site === SITE_VPN)).toBe(false);
  }, 30_000);

  it("computes exact end_bucket_counted on partial-overlap multi-height buckets with an uncounted hole", async () => {
    // range=2016 covers all 605 seeded heights [BASE .. TIP] -> bucket_size = 3
    // Bucket 4 is [BASE + 12 (uncounted), BASE + 13 (counted), BASE + 14 (counted)]: bucket.counted_heights = 2.
    // Feed Delta covers BASE .. BASE + 13 (overlap with bucket 4 is [12, 13] = 2 heights, of which ONLY 1 is counted!).
    const { status, body } = await callRoute("range=2016");
    expect(status).toBe(200);
    expect(body.bucket_size).toBe(3);
    const delta = body.feeds.find((f) => f.feed === FD)!;
    expect(delta).toBeDefined();
    expect(delta.last_height).toBe(BASE + 13);
    expect(delta.end_bucket_counted).toBe(1);
    expect(delta.bucket_covered[4]).toBe(1);
    const b4 = body.buckets[4];
    expect(b4).toMatchObject({ start_height: BASE + 12, end_height: BASE + 14, counted_heights: 2 });
    // Selector must see 1 of 1 counted height covered (state "full", missing 0, uncounted 1) — never a fake red gap!
    expect(feedBucketStatus(delta, b4, 4, body.from_height)).toEqual({
      state: "full",
      expected: 1,
      covered: 1,
      missing: 0,
      uncounted: 1,
      ratio: 1,
    });
  }, 30_000);

  it("includes excluded feeds because coverage only reads closed heights <= tip", async () => {
    const { status, body } = await callRoute("range=144", FA);
    expect(status).toBe(200);
    expect(body.feeds.some((f) => f.feed === FA)).toBe(true);
    expect(body.to_height).toBeLessThanOrEqual(body.tip_height);
  }, 30_000);
});

/**
 * The reads behind /api/block-providers (lib/blockProviders.ts): per active-chain block in a height range, its merkle
 * path length and the (feed, pool paid) nodes of stored templates carrying exactly its transaction set (the same merkle
 * branches: a full match, as block_template_matches() judges one, without its per-connection detail). Each matched
 * template's coinbase is parsed server-side against `pools` (lib/coinbasePayer.ts, matching backend/template_sets.py)
 * so coinbase bytes never leave this layer. The receive-time window is read first and passed as parameters, so
 * TimescaleDB drops the chunks outside it at planning (lib/db/postgres.ts).
 */
import { getPgPool } from './pg';
import { creditNodeKey, type CreditBlockRow, type MatchedNode } from '../blockProviders';
import { createPoolIdentifier, type PoolRule } from '../coinbasePayer';

type RawMatch = [feed: string, cb1: string, en1: string, en2len: number, cb2: string];

export async function getCreditRows(from: number, to: number): Promise<CreditBlockRow[]> {
  const pool = getPgPool();
  const [winRes, poolsRes] = await Promise.all([
    pool.query<{ t_from: string; t_to: string }>(
      'SELECT t_from::text AS t_from, t_to::text AS t_to FROM height_window($1, $2)', [from, to]),
    pool.query<{ id: number; name: string; tags: string[] | null; addresses: string[] | null; regexes: string[] | null }>(
      `SELECT id, name, tags, addresses,
              CASE WHEN jsonb_typeof(definition->'regexes') = 'array'
                   THEN ARRAY(SELECT jsonb_array_elements_text(definition->'regexes'))
                   ELSE '{}'::text[] END AS regexes
         FROM pools ORDER BY id`),
  ]);
  const w = winRes.rows[0];
  const rules: PoolRule[] = poolsRes.rows.map(r => ({
    id: Number(r.id),
    name: r.name,
    tags: r.tags ?? [],
    addresses: r.addresses ?? [],
    regexes: r.regexes ?? [],
  }));
  const identify = createPoolIdentifier(rules);

  // pool: the name the block was identified with (kept as it was); pool_now: that pool's current name, the one the
  // provider evidence uses for the pools feeds pay
  const { rows } = await pool.query<{
    height: number;
    hash: string;
    pool: string | null;
    pool_now: string | null;
    branches: number | null;
    matches: RawMatch[] | null;
  }>(
    `SELECT b.height, encode(b.block_hash, 'hex') AS hash, b.mining_pool->>'name' AS pool, p.name AS pool_now,
            (length(b.merkle_branches) / 32)::int AS branches,
            (SELECT jsonb_agg(jsonb_build_array(m.feed, m.cb1, m.en1, m.en2len, m.cb2))
               FROM (SELECT DISTINCT s.name AS feed,
                            encode(t.coinbase1, 'hex') AS cb1,
                            encode(t.extranonce1, 'hex') AS en1,
                            t.extranonce2_length AS en2len,
                            encode(t.coinbase2, 'hex') AS cb2
                       FROM templates t JOIN sources s ON s.id = t.source_id
                      WHERE t.height = b.height AND t.received_at >= $3::timestamptz AND t.received_at <= $4::timestamptz
                        AND length(b.merkle_branches) > 0 AND t.merkle_branches = b.merkle_branches) m) AS matches
       FROM blocks_best b LEFT JOIN pools p ON p.id = b.pool_id
      WHERE b.height BETWEEN $1 AND $2
      ORDER BY b.height DESC, b.block_hash`, [from, to, w?.t_from ?? '-infinity', w?.t_to ?? 'infinity']);

  return rows.map(r => {
    const rawMatches = r.matches ?? [];
    const seenNodes = new Map<string, MatchedNode>();
    const feedSet = new Set<string>();
    for (const [feed, cb1, en1, en2len, cb2] of rawMatches) {
      feedSet.add(feed);
      const paid = identify(cb1, en1, Number(en2len), cb2);
      const key = creditNodeKey(feed, paid);
      if (!seenNodes.has(key)) seenNodes.set(key, { feed, pool: paid });
    }
    return {
      height: Number(r.height),
      hash: r.hash,
      pool: r.pool,
      pool_now: r.pool_now,
      branches: r.branches === null ? null : Number(r.branches),
      feeds: [...feedSet].sort(),
      matches: [...seenNodes.values()],
    };
  });
}

export interface HeightBlockCreditRow extends CreditBlockRow {
  full_block: boolean;
  stale: boolean;
}

/**
 * Per block at one height — BOTH the active chain's block (blocks_best) and any currently-stale block (stale_blocks
 * with reorged_in_at IS NULL) — its merkle path length and matched (feed, pool paid) nodes (#463). Kept separate from
 * getCreditRows() so active-chain bucket reads and block shares can never double-count stale blocks.
 */
export async function getHeightCreditRows(
  height: number,
  excludePools: readonly string[] = [],
): Promise<HeightBlockCreditRow[]> {
  const pool = getPgPool();
  const [winRes, poolsRes] = await Promise.all([
    pool.query<{ t_from: string; t_to: string }>(
      'SELECT t_from::text AS t_from, t_to::text AS t_to FROM height_window($1, $1)', [height]),
    pool.query<{ id: number; name: string; tags: string[] | null; addresses: string[] | null; regexes: string[] | null }>(
      `SELECT id, name, tags, addresses,
              CASE WHEN jsonb_typeof(definition->'regexes') = 'array'
                   THEN ARRAY(SELECT jsonb_array_elements_text(definition->'regexes'))
                   ELSE '{}'::text[] END AS regexes
         FROM pools ORDER BY id`),
  ]);
  const w = winRes.rows[0];
  const rules: PoolRule[] = poolsRes.rows.map(r => ({
    id: Number(r.id),
    name: r.name,
    tags: r.tags ?? [],
    addresses: r.addresses ?? [],
    regexes: r.regexes ?? [],
  }));
  const identify = createPoolIdentifier(rules);

  type HeightBlockRow = {
    height: number;
    hash: string;
    pool: string | null;
    pool_now: string | null;
    branches: number | null;
    full_block: boolean;
    stale: boolean;
    matches: RawMatch[] | null;
  };
  const params = [height, w?.t_from ?? '-infinity', w?.t_to ?? 'infinity', excludePools];
  const selectMatches = `
     SELECT ab.height, encode(ab.block_hash, 'hex') AS hash, ab.pool, ab.pool_now,
            (length(ab.merkle_branches) / 32)::int AS branches, ab.full_block, ab.stale,
            (SELECT jsonb_agg(jsonb_build_array(m.feed, m.cb1, m.en1, m.en2len, m.cb2))
               FROM (SELECT DISTINCT src.name AS feed,
                            encode(t.coinbase1, 'hex') AS cb1,
                            encode(t.extranonce1, 'hex') AS en1,
                            t.extranonce2_length AS en2len,
                            encode(t.coinbase2, 'hex') AS cb2
                       FROM templates t JOIN sources src ON src.id = t.source_id
                      WHERE t.height = ab.height AND t.received_at >= $2::timestamptz AND t.received_at <= $3::timestamptz
                        AND src.name <> ALL ($4::text[])
                        AND length(ab.merkle_branches) > 0 AND t.merkle_branches = ab.merkle_branches) m) AS matches
       FROM all_blocks ab
      ORDER BY ab.stale, ab.block_hash`;

  let rows: HeightBlockRow[];
  try {
    rows = (await pool.query<HeightBlockRow>(
      `WITH all_blocks AS (
         SELECT b.height, b.block_hash, b.mining_pool->>'name' AS pool, p.name AS pool_now,
                b.merkle_branches, true AS full_block, false AS stale
           FROM blocks_best b LEFT JOIN pools p ON p.id = b.pool_id
          WHERE b.height = $1
         UNION ALL
         SELECT s.height, s.block_hash,
                COALESCE(s.mining_pool->>'name', b.mining_pool->>'name') AS pool,
                COALESCE(ps.name, pb.name) AS pool_now,
                COALESCE(s.merkle_branches, b.merkle_branches) AS merkle_branches,
                (s.full_block OR COALESCE(s.merkle_branches, b.merkle_branches) IS NOT NULL) AS full_block,
                true AS stale
           FROM stale_blocks s
           LEFT JOIN blocks b ON b.block_hash = s.block_hash
           LEFT JOIN pools ps ON ps.id = s.pool_id
           LEFT JOIN pools pb ON pb.id = b.pool_id
          WHERE s.height = $1 AND s.reorged_in_at IS NULL
       )${selectMatches}`,
      params)).rows;
  } catch (err: unknown) {
    // Web deployed ahead of migration 20261224000001 (stale_blocks.merkle_branches not added yet): still serve
    // active-chain block credit from blocks_best without failing.
    if (!['42703', '42883', '42P01'].includes((err as { code?: string } | null)?.code ?? '')) throw err;
    rows = (await pool.query<HeightBlockRow>(
      `WITH all_blocks AS (
         SELECT b.height, b.block_hash, b.mining_pool->>'name' AS pool, p.name AS pool_now,
                b.merkle_branches, true AS full_block, false AS stale
           FROM blocks_best b LEFT JOIN pools p ON p.id = b.pool_id
          WHERE b.height = $1
       )${selectMatches}`,
      params)).rows;
  }

  return rows.map(r => {
    const rawMatches = r.matches ?? [];
    const seenNodes = new Map<string, MatchedNode>();
    const feedSet = new Set<string>();
    for (const [feed, cb1, en1, en2len, cb2] of rawMatches) {
      feedSet.add(feed);
      const paid = identify(cb1, en1, Number(en2len), cb2);
      const key = creditNodeKey(feed, paid);
      if (!seenNodes.has(key)) seenNodes.set(key, { feed, pool: paid });
    }
    return {
      height: Number(r.height),
      hash: r.hash,
      pool: r.pool,
      pool_now: r.pool_now,
      branches: r.branches === null ? null : Number(r.branches),
      full_block: r.full_block,
      stale: r.stale,
      feeds: [...feedSet].sort(),
      matches: [...seenNodes.values()],
    };
  });
}

/**
 * The reads behind the height digest (lib/heightDigest.ts; /api/height-digest and /llms/height/<h>). Everything is
 * counted in Postgres and comes back as a few hundred short rows: no template bytes, no job ids, no extranonce and no
 * coinbase leave the database here. All SQL is parameterized.
 *
 * Templates are read like the other per-height reads (lib/db/postgres.ts): only the rows received inside each
 * height's window (template_height_windows), with the range's window passed as parameters so TimescaleDB drops the
 * chunks outside it at planning. Every connection of a feed is read, not one stream per feed; exact copies on a
 * feed's connections count once, paired as templates_copies pairs them (the k-th copy on one connection with the k-th
 * on another).
 *
 * The newest chunk's statistics can lag far behind its rows (24 estimated, 44,000 read), so the planner may expect
 * one row from every step and choose nested loops. The statement is written so that such a plan stays cheap: pairs
 * come from each shared set's list of feeds, never from joining the sets to themselves (325 million comparisons,
 * 40 s, on 22 heights of production data), and the one join left is between two materialized per-feed lists.
 */
import { getPgPool } from './pg';
import type { MatchRowSql } from './block-template-matches';
import { SOURCE_RANK_SQL } from './sources';
import { maskTemplate } from '../connectionMask';
import type { MidHeightTemplateRow } from '../midHeightChanges';

/** A height's window: whether it has closed (nothing for the height can still arrive), and the whole range's bounds. */
export interface HeightWindowSql { height: number; final: boolean; t_from: string; t_to: string }

/**
 * Per height in [from, to]: whether its receive window has closed (isHeightFinal's rule), with the receive-time range
 * covering all of them as text ('-infinity' / 'infinity' round-trip as parameters), the same on every row.
 */
export async function getHeightWindows(from: number, to: number): Promise<HeightWindowSql[]> {
  const { rows } = await getPgPool().query<HeightWindowSql>(
    `SELECT w.height, w.w_to < now() AS final,
            (min(w.w_from) OVER ())::text AS t_from, (max(w.w_to) OVER ())::text AS t_to
       FROM template_height_windows($1, $2) w
      ORDER BY w.height`, [from, to]);
  return rows;
}

/**
 * One counted row about the templates at a height. By `kind`:
 *   feed    per feed: templates, distinct non-empty transaction sets (`sets`), empty templates, connections with a
 *           template, and its first template, first empty template and first non-empty one (µs since the epoch)
 *   parent  per feed and parent (`parent`: display-order hex, null if the prev_hash isn't 32 bytes): templates, first
 *   pair    per two feeds (`feed` < `other`): the distinct non-empty transaction sets both received (`sets`)
 *   match   per feed: templates carrying exactly the transaction set of the active chain's block at that height
 *           (its stored merkle path; an empty block has none), the connections that received one, and the first
 *   block   per active-chain block (`feed` is ''): its merkle path length in `sets` (null: not stored yet), as it was
 *           when the templates were counted
 * Counts are over every connection; the times (first ...) over timeable connections only (timing_source(): a kind
 * 'vpn' connection's receive times include a tunnel), null where only kind 'vpn' connections had the templates.
 */
export interface TemplateCountSql {
  kind: 'feed' | 'parent' | 'pair' | 'match' | 'block';
  height: number;
  feed: string;
  other: string | null;
  parent: string | null;
  templates: number | null;
  sets: number | null;
  empty_templates: number | null;
  conns: number | null;
  first_us: string | null;
  first_empty_us: string | null;
  first_set_us: string | null;
}

const us = (expr: string) => `(extract(epoch FROM ${expr}) * 1000000)::bigint::text`;

/**
 * The counts for heights [from, to], in one statement (the templates are scanned once). `tFrom` / `tTo`: the range's
 * window from getHeightWindows, read first in its own round trip.
 */
export async function getTemplateCounts(from: number, to: number, tFrom: string, tTo: string): Promise<TemplateCountSql[]> {
  const { rows } = await getPgPool().query<TemplateCountSql>(
    `WITH per_source AS (   -- each exact template, per connection: how often it was sent, and first when (a kind 'vpn'
                            -- connection's rows count, untimed: first_at NULL, which every min() below skips)
       SELECT t.height, s.name AS feed, t.source_id, t.prev_hash, t.merkle_branches, t.version, t.nbits, t.ntime,
              count(*) AS n, min(t.received_at) FILTER (WHERE timing_source(s.kind)) AS first_at
         FROM templates t
         JOIN sources s ON s.id = t.source_id
         JOIN template_height_windows($1, $2) w ON w.height = t.height
                                               AND t.received_at >= w.w_from AND t.received_at <= w.w_to
        WHERE t.height BETWEEN $1 AND $2 AND t.received_at >= $3 AND t.received_at <= $4 AND s.name <> ''
        GROUP BY t.height, s.name, t.source_id, t.prev_hash, t.merkle_branches, t.version, t.nbits, t.ntime
     ), per_key AS (        -- per feed: copies on its other connections matched one-to-one
       SELECT p.height, p.feed, p.prev_hash, p.merkle_branches, max(p.n) AS n, min(p.first_at) AS first_at
         FROM per_source p
        GROUP BY p.height, p.feed, p.prev_hash, p.merkle_branches, p.version, p.nbits, p.ntime
     ), per_set AS (        -- per feed, parent and transaction set
       SELECT k.height, k.feed, k.prev_hash, k.merkle_branches, sum(k.n) AS n, min(k.first_at) AS first_at
         FROM per_key k
        GROUP BY k.height, k.feed, k.prev_hash, k.merkle_branches
     ), feed_totals AS (    -- per feed: its templates, distinct non-empty sets, empty templates, firsts
       SELECT x.height, x.feed, sum(x.n) AS templates,
              count(DISTINCT x.merkle_branches) FILTER (WHERE length(x.merkle_branches) > 0) AS sets,
              coalesce(sum(x.n) FILTER (WHERE length(x.merkle_branches) = 0), 0) AS empty_templates,
              min(x.first_at) AS first_at,
              min(x.first_at) FILTER (WHERE length(x.merkle_branches) = 0) AS first_empty_at,
              min(x.first_at) FILTER (WHERE length(x.merkle_branches) > 0) AS first_set_at
         FROM per_set x
        GROUP BY x.height, x.feed
     ), feed_conns AS MATERIALIZED (   -- else it is counted again for every feed it is joined to (below)
       SELECT p.height, p.feed, count(DISTINCT p.source_id) AS conns FROM per_source p GROUP BY p.height, p.feed
     ), set_feeds AS (      -- per non-empty transaction set: the feeds that received it, when more than one
       SELECT x.height, array_agg(DISTINCT x.feed COLLATE "C" ORDER BY x.feed COLLATE "C") AS feeds
         FROM per_set x
        WHERE length(x.merkle_branches) > 0
        GROUP BY x.height, x.merkle_branches
       HAVING count(DISTINCT x.feed) > 1
     )
     SELECT 'feed' AS kind, t.height, t.feed, NULL::text AS other, NULL::text AS parent,
            t.templates::int AS templates, t.sets::int AS sets, t.empty_templates::int AS empty_templates,
            c.conns::int AS conns,
            ${us('t.first_at')} AS first_us,
            ${us('t.first_empty_at')} AS first_empty_us,
            ${us('t.first_set_at')} AS first_set_us
       FROM feed_totals t
       JOIN feed_conns c ON c.height = t.height AND c.feed = t.feed
     UNION ALL
     SELECT 'parent', x.height, x.feed, NULL, encode(stratum_prev_hash_to_block_hash(x.prev_hash), 'hex'),
            sum(x.n)::int, NULL, NULL, NULL, ${us('min(x.first_at)')}, NULL, NULL
       FROM per_set x
      GROUP BY x.height, x.feed, x.prev_hash
     UNION ALL
     SELECT 'pair', f.height, f.feeds[i], f.feeds[j], NULL, NULL, count(*)::int, NULL, NULL, NULL, NULL, NULL
       FROM set_feeds f
      CROSS JOIN LATERAL generate_series(1, cardinality(f.feeds)) i
      CROSS JOIN LATERAL generate_series(i + 1, cardinality(f.feeds)) j
      GROUP BY f.height, f.feeds[i], f.feeds[j]
     UNION ALL
     SELECT 'match', p.height, p.feed, NULL, NULL, sum(p.n)::int, NULL, NULL, count(DISTINCT p.source_id)::int,
            ${us('min(p.first_at)')}, NULL, NULL
       FROM per_source p
       JOIN blocks_best b ON b.height = p.height AND b.merkle_branches = p.merkle_branches
      WHERE length(b.merkle_branches) > 0
      GROUP BY p.height, p.feed
     UNION ALL
     SELECT 'block', b.height, '', NULL, NULL, NULL, (length(b.merkle_branches) / 32)::int, NULL, NULL, NULL, NULL, NULL
       FROM blocks_best b
      WHERE b.height BETWEEN $1 AND $2
     ORDER BY 2, 1, 3, 4   -- the whole union: by height, kind, feed`,
    [from, to, tFrom, tTo]);
  return rows;
}

/** A block of the active chain, with what the digest states about it (no coinbase bytes). */
export interface DigestBlockSql {
  height: number;
  hash: string;                  // display order
  pool: string | null;           // mining_pool.name, as identified when the block was stored
  identified_by: string | null;  // 'address' | 'tag'
  template_creator: string | null;   // a miner-built template's creator, when the block names one
  seen_ms: string | null;        // when it reached our node (seen_at); null: not seen live
  seen_via: string | null;       // 'zmq' | 'reconcile' | null (docs/methodology.md, "Blocks")
  time_ms: string;               // its header time, set by the miner
  tx_count: number | null;
  size: number | null;
  weight: number | null;
  branches: number | null;       // its coinbase merkle path length; null: not stored
  has_findings: boolean;
  flags: unknown;                // analysis.flags, only for the height asked for (`flagsAt`)
}

/**
 * The active chain's blocks at heights [from, to], lowest first. Two blocks at one height that are both not recorded
 * as stale come in getBlockByHeight's order (the one we saw first is "the block at the height"): callers keep the first.
 */
export async function getDigestBlocks(from: number, to: number, flagsAt: number): Promise<DigestBlockSql[]> {
  const { rows } = await getPgPool().query<DigestBlockSql>(
    `SELECT b.height, encode(b.block_hash, 'hex') AS hash, nullif(b.mining_pool->>'name', '') AS pool,
            b.mining_pool->>'identification_method' AS identified_by,
            nullif(b.mining_pool->>'datum_template_creator', '') AS template_creator,
            (extract(epoch FROM b.seen_at) * 1000)::bigint::text AS seen_ms, b.seen_via,
            (extract(epoch FROM b.block_time) * 1000)::bigint::text AS time_ms,
            b.tx_count, b.size, b.weight, (length(b.merkle_branches) / 32)::int AS branches,
            coalesce(b.analysis ? 'flags', false) AS has_findings,
            CASE WHEN b.height = $3 THEN b.analysis->'flags' END AS flags
       FROM blocks_best b
      WHERE b.height BETWEEN $1 AND $2
      ORDER BY b.height, b.seen_at ASC NULLS LAST, b.block_time, b.block_hash`, [from, to, flagsAt]);
  return rows;
}

/** The recorded stale blocks (stale now) at heights [from, to], as display-order hex with their height and miner. */
export async function getStaleBlocksAt(from: number, to: number): Promise<{ height: number; hash: string; pool: string | null }[]> {
  const { rows } = await getPgPool().query<{ height: number; hash: string; pool: string | null }>(
    `SELECT s.height, encode(s.block_hash, 'hex') AS hash, nullif(s.mining_pool->>'name', '') AS pool
       FROM stale_blocks s
      WHERE s.reorged_in_at IS NULL AND s.height BETWEEN $1 AND $2
      ORDER BY s.height, s.block_hash`, [from, to]);
  return rows;
}

/**
 * getMatchRows (lib/db/block-template-matches.ts) cut to what a digest states: the rows that carry exactly the block's
 * transaction set, and otherwise those that agree with it furthest (the closest sets). A height's other partial
 * matches, most of its transaction sets, stay in the database.
 */
export async function getDigestMatchRows(height: number): Promise<MatchRowSql[]> {
  const { rows } = await getPgPool().query<MatchRowSql>(
    `WITH m AS MATERIALIZED (
       SELECT encode(b.block_hash, 'hex') AS block_hash, f.pool, r.conn, f.source_id::int AS source_id,
              (extract(epoch FROM f.first_received) * 1000000)::bigint::text AS first_us, r.timing, f.n_rows::text AS n_rows,
              f.branches, f.match_depth, f.full_match, f.coinbase_prefix, f.coinbase_suffix, f.coinbase_layout,
              f.first_received
         FROM block_template_matches($1, $1) f
         -- the block as stored: block_template_matches gave its hash byte-reversed before 20261125000001, so either order
         JOIN blocks_best b ON b.height = f.height
                           AND f.block_hash IN (encode(b.block_hash, 'hex'), hash_display(b.block_hash))
         JOIN (SELECT id, ${SOURCE_RANK_SQL}::int AS conn, timing_source(kind) AS timing FROM sources) r
           ON r.id = f.source_id
     )
     SELECT m.block_hash, m.pool, m.conn, m.source_id, m.first_us, m.timing, m.n_rows, m.branches, m.match_depth,
            m.full_match, m.coinbase_prefix, m.coinbase_suffix, m.coinbase_layout
       FROM m
      WHERE m.full_match OR m.match_depth = (SELECT max(x.match_depth) FROM m x)
      ORDER BY m.full_match DESC, m.match_depth DESC, NOT m.timing, m.first_received`, [height]);
  return rows;
}

/**
 * Distinct per-connection template coinbase/version rows at one height, ordered chronologically by first receive time,
 * for detecting rare mid-height changes (lib/midHeightChanges.ts; #460). Never selects extranonce1 bytes or job_id,
 * and applies COINBASE_REDACT to coinbase1/coinbase2 before returning so collector account names never leave this layer.
 */
export async function getMidHeightRows(height: number): Promise<MidHeightTemplateRow[]> {
  const pool = getPgPool();
  const winRes = await pool.query<{ t_from: string; t_to: string }>(
    'SELECT t_from::text AS t_from, t_to::text AS t_to FROM height_window($1, $1)', [height]);
  const w = winRes.rows[0];
  if (!w) return [];
  const { rows } = await pool.query<{
    feed: string;
    source_id: number;
    version: string | number;
    coinbase1: string;
    coinbase2: string;
    extranonce1_len: number;
    extranonce2_length: number;
    ntime: string | number;
  }>(
    `SELECT d.feed, d.source_id, d.version, d.coinbase1, d.coinbase2, d.extranonce1_len, d.extranonce2_length, d.ntime
       FROM (
         SELECT DISTINCT ON (s.name, t.source_id, t.version, t.coinbase1, t.coinbase2, length(t.extranonce1), t.extranonce2_length)
                s.name AS feed, t.source_id::int AS source_id, t.version,
                encode(t.coinbase1, 'hex') AS coinbase1,
                encode(t.coinbase2, 'hex') AS coinbase2,
                coalesce(length(t.extranonce1), 0)::int AS extranonce1_len,
                t.extranonce2_length::int AS extranonce2_length,
                t.ntime,
                t.received_at AS first_at
           FROM templates t
           JOIN sources s ON s.id = t.source_id
          WHERE t.height = $1 AND t.received_at >= $2::timestamptz AND t.received_at <= $3::timestamptz AND s.name <> ''
          ORDER BY s.name, t.source_id, t.version, t.coinbase1, t.coinbase2, length(t.extranonce1), t.extranonce2_length, t.received_at
       ) d
      ORDER BY d.first_at, d.source_id`,
    [height, w.t_from, w.t_to]);
  return rows.map(r => {
    const rawCb1 = Buffer.isBuffer(r.coinbase1) ? r.coinbase1.toString('hex') : String(r.coinbase1 ?? '');
    const rawCb2 = Buffer.isBuffer(r.coinbase2) ? r.coinbase2.toString('hex') : String(r.coinbase2 ?? '');
    const masked = maskTemplate({ pool_name: r.feed, coinbase1: rawCb1, coinbase2: rawCb2 });
    return {
      feed: r.feed,
      source_id: Number(r.source_id),
      version: Number(r.version),
      coinbase1: masked.coinbase1,
      coinbase2: masked.coinbase2,
      extranonce1_len: Number(r.extranonce1_len),
      extranonce2_length: Number(r.extranonce2_length),
      ntime: Number(r.ntime),
    };
  });
}

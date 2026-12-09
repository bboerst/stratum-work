/**
 * The reads behind /api/block-providers (lib/blockProviders.ts): per active-chain block in a height range, its merkle
 * path length and the feeds whose templates carried exactly its transaction set (the same merkle branches: a full
 * match, as block_template_matches() judges one, without its per-connection detail). The receive-time window is read
 * first and passed as parameters, so TimescaleDB drops the chunks outside it at planning (lib/db/postgres.ts).
 */
import { getPgPool } from './pg';
import type { CreditBlockRow } from '../blockProviders';

export async function getCreditRows(from: number, to: number): Promise<CreditBlockRow[]> {
  const pool = getPgPool();
  const { rows: [w] } = await pool.query<{ t_from: string; t_to: string }>(
    'SELECT t_from::text AS t_from, t_to::text AS t_to FROM height_window($1, $2)', [from, to]);
  // pool: the name the block was identified with (kept as it was); pool_now: that pool's current name, the one the
  // provider evidence uses for the pools feeds pay
  const { rows } = await pool.query<{ height: number; hash: string; pool: string | null; pool_now: string | null; branches: number | null; feeds: string[] | null }>(
    `SELECT b.height, encode(b.block_hash, 'hex') AS hash, b.mining_pool->>'name' AS pool, p.name AS pool_now,
            (length(b.merkle_branches) / 32)::int AS branches,
            (SELECT array_agg(DISTINCT s.name ORDER BY s.name)
               FROM templates t JOIN sources s ON s.id = t.source_id
              WHERE t.height = b.height AND t.received_at >= $3::timestamptz AND t.received_at <= $4::timestamptz
                AND length(b.merkle_branches) > 0 AND t.merkle_branches = b.merkle_branches) AS feeds
       FROM blocks_best b LEFT JOIN pools p ON p.id = b.pool_id
      WHERE b.height BETWEEN $1 AND $2
      ORDER BY b.height DESC, b.block_hash`, [from, to, w?.t_from ?? '-infinity', w?.t_to ?? 'infinity']);
  return rows.map(r => ({ height: Number(r.height), hash: r.hash, pool: r.pool, pool_now: r.pool_now, branches: r.branches === null ? null : Number(r.branches), feeds: r.feeds ?? [] }));
}
